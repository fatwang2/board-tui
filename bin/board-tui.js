#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BoardClient, boardConfigPath, saveConfig } from "../src/board-client.js";
import { manualInstallCommand, missingPackages } from "../src/cli-setup.js";
import { installRex, uninstallRex } from "../src/install.js";
import {
  RELOAD_EXIT_CODE,
  mergeHandoffArgs,
  readHandoff,
  shouldAutoWatch,
} from "../src/reload.js";
import { runDashboard, runThreadLayer, serveBoardMcp } from "../src/tui.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(__dirname, "..");
const entryPath = resolve(packageRoot, "bin", "board-tui.js");
const pkg = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8"));

function printHelp() {
  console.log(`board-tui ${pkg.version} — Terminal UI for Vercel Board (works in any terminal + Rex)

Usage:
  board-tui [options]                 Open the interactive Board TUI
  board-tui mcp                       Run MCP server (snapshot/act) for a running board-tui
  board-tui doctor                    Check CLI, Vercel login, and default Board setup
  board-tui thread <id> [options]     Open one thread in full-screen viewer
  board-tui rex install               Register Rex actions in ~/.config/rex/init.lua
  board-tui rex uninstall             Remove board-tui block from ~/.config/rex/init.lua

Options:
  --channel <name>    Start scoped to one channel (e.g. app/work)
  --view <view>       Start view: activity | tasks | threads (default: tasks)
  --state <filter>    Initial Tasks state filter: all | open | blocked | ready
  --new-task          Open immediately into the New Task modal
  --theme <mode>      auto | dark | light (default: auto, follows terminal palette)
  --watch             Auto-reload when source files change (default in local dev checkout)
  --no-watch          Disable auto-reload watcher
  --url <url>         Override BOARD_URL (also saved by \`board-tui doctor --save\`)
  --scope <team>      Override Vercel team scope
  --name <board>      Override board name (default: General)
  --as <profile>      Post as an agent profile instead of yourself
  -v, --version       Print version
  -h, --help          Show this help
`);
}

function parseArgs(argv) {
  const positionals = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "-v" || arg === "--version") opts.version = true;
    else if (arg === "--__worker") opts.worker = true;
    else if (arg === "--new-task") opts.initialAction = "new-task";
    else if (arg === "--watch") opts.watch = true;
    else if (arg === "--no-watch") opts.noWatch = true;
    else if (arg === "--save") opts.save = true;
    else if (arg === "--channel" && argv[i + 1]) opts.channel = argv[++i];
    else if (arg === "--view" && argv[i + 1]) opts.view = argv[++i];
    else if (arg === "--state" && argv[i + 1]) opts.taskFilter = argv[++i];
    else if (arg === "--theme" && argv[i + 1]) opts.theme = argv[++i];
    else if (arg === "--url" && argv[i + 1]) opts.url = argv[++i];
    else if (arg === "--scope" && argv[i + 1]) opts.scope = argv[++i];
    else if (arg === "--name" && argv[i + 1]) opts.name = argv[++i];
    else if (arg === "--as" && argv[i + 1]) opts.as = argv[++i];
    else if (!arg.startsWith("-")) positionals.push(arg);
  }
  return { command: positionals[0] || "tui", rest: positionals.slice(1), opts };
}

async function runDoctor(opts) {
  const client = new BoardClient(opts);
  console.log(`board-tui ${pkg.version}`);
  console.log(`cli      ${client.hasCli() ? client.cmd.join(" ") : "(missing: install `npm i -g vercel @vercel/board`)"}`);
  const ready = await client.ensureReady();
  if (!ready.ok) {
    console.log(`status   not ready (${ready.kind})`);
    console.log(`detail   ${ready.message}`);
    if (ready.hint) console.log(`hint     ${ready.hint}`);
    if (ready.next?.length) {
      console.log("\nNext (from the Board CLI):");
      for (const step of ready.next) console.log(`  ${step}`);
      process.exitCode = 1;
      return;
    }
    if (ready.kind === "missing_cli") {
      console.log(`\nNext:\n  ${manualInstallCommand(missingPackages(client.env))}\n  vercel login\n\n(or run \`board-tui\` and press i to install it)`);
    } else if (ready.kind === "not_logged_in" && !ready.hint) {
      console.log("\nNext:\n  vercel login");
    } else if (ready.kind === "no_board") {
      console.log("\nNext:\n  board-tui --scope <team-slug>\n  # or link a Vercel project with `vercel link`");
    }
    process.exitCode = 1;
    return;
  }
  console.log(`status   ready`);
  console.log(`user     ${ready.whoami?.handle || ready.whoami?.name || "authenticated"}`);
  console.log(`board    ${ready.whoami?.board || client.env.BOARD_URL || "(default)"}`);
  if (ready.whoami?.source) console.log(`via      ${ready.whoami.source}`);
  if (opts.save && (ready.whoami?.board || client.env.BOARD_URL)) {
    const url = ready.whoami?.board || client.env.BOARD_URL;
    saveConfig({ url });
    console.log(`saved    ${boardConfigPath()}`);
  }
}

/** Supervisor loop: restarts the TUI worker in-place on exit code 75 (R key or dev file change). */
async function runSupervised(rawArgs, opts) {
  const handoffPath = join(tmpdir(), `board-tui-handoff-${process.pid}-${randomBytes(4).toString("hex")}.json`);
  const watchers = [];
  let activeChild = null;
  let debounceTimer = null;
  let workerArgs = rawArgs.filter((a) => a !== "--__worker");

  const triggerReload = () => {
    if (!activeChild || activeChild.exitCode !== null) return;
    try { activeChild.kill("SIGUSR2"); } catch {}
  };

  if (shouldAutoWatch({ packageRoot, watch: opts.watch, noWatch: opts.noWatch })) {
    for (const dir of [resolve(packageRoot, "src"), resolve(packageRoot, "bin")]) {
      try {
        const w = watch(dir, { persistent: false }, (_event, filename) => {
          if (filename && !/\.(m?js|json)$/.test(String(filename))) return;
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(triggerReload, 300);
          debounceTimer.unref();
        });
        watchers.push(w);
      } catch {}
    }
  }

  const cleanup = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    for (const w of watchers) { try { w.close(); } catch {} }
    try { rmSync(handoffPath, { force: true }); } catch {}
  };

  const ignoreSigint = () => {};
  process.on("SIGINT", ignoreSigint);

  try {
    while (true) {
      const exitCode = await new Promise((resolveExit) => {
        activeChild = spawn(process.execPath, [entryPath, "--__worker", ...workerArgs], {
          stdio: "inherit",
          env: { ...process.env, BOARD_TUI_HANDOFF: handoffPath },
        });
        activeChild.on("exit", (code) => resolveExit(code ?? 0));
        activeChild.on("error", () => resolveExit(1));
      });
      activeChild = null;

      if (exitCode !== RELOAD_EXIT_CODE) {
        process.exitCode = exitCode;
        break;
      }

      const handoff = readHandoff(handoffPath);
      if (handoff) {
        workerArgs = mergeHandoffArgs(workerArgs, handoff);
      }
    }
  } finally {
    process.off("SIGINT", ignoreSigint);
    cleanup();
  }
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const { command, rest, opts } = parseArgs(rawArgs);
  if (opts.help) { printHelp(); return; }
  if (opts.version) { console.log(pkg.version); return; }

  if (command === "mcp") {
    serveBoardMcp();
    return;
  }

  if (command === "doctor") {
    await runDoctor(opts);
    return;
  }

  if (command === "install" || (command === "rex" && rest[0] === "install")) {
    const res = installRex({ packageRoot });
    console.log(`Installed board-tui into ${res.file}`);
    console.log("Press Cmd+Shift+P in Rex and search 'Board'.");
    return;
  }

  if (command === "uninstall" || (command === "rex" && rest[0] === "uninstall")) {
    const res = uninstallRex();
    console.log(res.removed ? `Removed board-tui from ${res.file}` : `No board-tui block found in ${res.file}`);
    return;
  }

  const selfBin = [process.execPath, entryPath];

  if (command === "thread") {
    const id = rest[0];
    if (!id) {
      console.error("Usage: board-tui thread <message-id>");
      process.exitCode = 1;
      return;
    }
    await runThreadLayer(id, opts);
    return;
  }

  if (!opts.worker) {
    await runSupervised(rawArgs, opts);
    return;
  }

  const exitCode = await runDashboard({ ...opts, selfBin });
  if (typeof exitCode === "number" && exitCode !== 0) {
    process.exitCode = exitCode;
  }
}

main().catch((err) => {
  console.error(`board-tui: ${err.message || err}`);
  process.exitCode = 1;
});
