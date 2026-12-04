// Async client around `vb` (or `vercel board` fallback).
// Supports zero-config auto-discovery of the user's default Vercel Board and clear setup diagnostics.
import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 16 * 1024 * 1024;

export function boardConfigPath(env = process.env) {
  const xdg = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(xdg, "board-tui", "config.json");
}

export function loadSavedConfig(env = process.env) {
  try {
    const file = boardConfigPath(env);
    if (!existsSync(file)) return {};
    return JSON.parse(readFileSync(file, "utf8")) || {};
  } catch {
    return {};
  }
}

export function saveConfig(patch, env = process.env) {
  const file = boardConfigPath(env);
  const current = loadSavedConfig(env);
  const next = { ...current, ...patch };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(next, null, 2) + "\n", "utf8");
  return next;
}

/** Look up BOARD_URL from ~/.zshrc as a fallback when launched without a login shell. */
function fallbackZshrcBoardUrl() {
  try {
    const zshrc = join(homedir(), ".zshrc");
    if (!existsSync(zshrc)) return null;
    const text = readFileSync(zshrc, "utf8");
    const m = /^\s*export\s+BOARD_URL=["']?([^"'\s#]+)["']?/m.exec(text);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export function findBinaryOnPath(name, envPath) {
  const dirs = [dirname(process.execPath), ...(envPath ? envPath.split(":") : [])];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Build child env: preserve auth & BOARD_URL, drop agent profile unless explicitly requested. */
export function buildEnv(options = {}) {
  const env = { ...process.env };
  const nodeBinDir = dirname(process.execPath);
  if (env.PATH && !env.PATH.split(":").includes(nodeBinDir)) {
    env.PATH = `${nodeBinDir}:${env.PATH}`;
  } else if (!env.PATH) {
    env.PATH = `${nodeBinDir}:/usr/local/bin:/usr/bin:/bin`;
  }
  if (!options.as) {
    delete env.BOARD_PROFILE;
    delete env.CLAUDECODE;
  }
  if (options.url) {
    env.BOARD_URL = options.url;
  } else if (!env.BOARD_URL && !options.scope) {
    const saved = loadSavedConfig(env);
    const inferred = saved.url || fallbackZshrcBoardUrl();
    if (inferred) env.BOARD_URL = inferred;
  }
  return env;
}

/** Resolve which CLI invocation to use (`vb` preferred, fallback to `vercel board`). */
export function resolveCommand(options = {}, env = process.env) {
  if (options.bin && Array.isArray(options.bin) && options.bin.length > 0) {
    return options.bin;
  }
  if (env.BOARD_TUI_VB) return [env.BOARD_TUI_VB];
  const vb = findBinaryOnPath("vb", env.PATH);
  if (vb) return [vb];
  const vercel = findBinaryOnPath("vercel", env.PATH);
  if (vercel) return [vercel, "board"];
  return null;
}

/** Classify a CLI error into an actionable onboarding state (or null for normal runtime errors). */
export function classifySetupError(err) {
  const msg = String(err?.message || err || "");
  const guidance = { hint: err?.hint || null, next: err?.next || [], vercelLogin: Boolean(err?.vercelLogin) };
  if (err?.reason === "login_required" || err?.reason === "unauthorized" || err?.reason === "wrong_audience") {
    return { kind: "not_logged_in", message: msg, ...guidance };
  }
  if (err?.code === "ENOENT" || /ENOENT|not found|command not found|neither vb nor vercel/i.test(msg)) {
    return { kind: "missing_cli", message: msg };
  }
  if (/not logged in|vercel login|unauthenticated|401|missing.*token/i.test(msg)) {
    return { kind: "not_logged_in", message: msg, ...guidance, vercelLogin: guidance.vercelLogin || /vercel login|not logged in to vercel/i.test(msg) };
  }
  if (/no board to use|board_not_found|no team|scope/i.test(msg)) {
    return { kind: "no_board", message: msg, ...guidance };
  }
  return null;
}

function globalFlags(options = {}) {
  const flags = [];
  if (options.url) flags.push("--url", options.url);
  if (options.scope) flags.push("--scope", options.scope);
  if (options.name) flags.push("--name", options.name);
  if (options.as) flags.push("--as", options.as);
  return flags;
}

/** One `next` step of a CLI JSON error as text: its command, else its argv, else its instruction. */
function describeNext(step) {
  if (!step || typeof step !== "object") return null;
  const command = step.command || (Array.isArray(step.argv) ? step.argv.join(" ") : null);
  if (step.instruction && command) return `${step.instruction}: ${command}`;
  return command || step.instruction || null;
}

/**
 * Turn a failed CLI run into `{ message, reason, hint, next }`. The CLI's `--json` errors carry a
 * `reason`, a `hint`, and `next` steps that say how to fix it; plain-text errors give a message only.
 */
export function parseCliError(stderr, stdout, fallback) {
  const raw = (stderr || stdout || "").trim();
  if (!raw) return { message: fallback, reason: null, hint: null, next: [] };
  const start = raw.indexOf("{");
  if (start >= 0) {
    try {
      const parsed = JSON.parse(raw.slice(start));
      const message = parsed?.error?.message || parsed?.message || parsed?.reason;
      if (message) {
        const next = Array.isArray(parsed.next) ? parsed.next : [];
        return {
          message: String(message),
          reason: typeof parsed.reason === "string" ? parsed.reason : null,
          hint: typeof parsed.hint === "string" ? parsed.hint : null,
          next: next.map(describeNext).filter(Boolean),
          vercelLogin: next.some((step) => Array.isArray(step?.argv) && step.argv[0] === "vercel" && step.argv[1] === "login"),
        };
      }
    } catch {
      // Plain text error
    }
  }
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const meaningful = lines.filter((l) => !/^Vercel CLI \d+/i.test(l));
  return { message: meaningful[0] || lines[0] || fallback, reason: null, hint: null, next: [] };
}

/** An Error for a failed CLI run, carrying the CLI's reason, hint, and next steps. */
function cliError(stderr, stdout, fallback) {
  const info = parseCliError(stderr, stdout, fallback);
  const err = new Error(info.message);
  err.reason = info.reason;
  err.hint = info.hint;
  err.next = info.next;
  err.vercelLogin = Boolean(info.vercelLogin);
  return err;
}

function parseJsonOutput(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const firstBrace = trimmed.indexOf("{");
  const firstBracket = trimmed.indexOf("[");
  let start = -1;
  if (firstBrace >= 0 && firstBracket >= 0) start = Math.min(firstBrace, firstBracket);
  else start = Math.max(firstBrace, firstBracket);
  const candidate = start >= 0 ? trimmed.slice(start) : trimmed;
  return JSON.parse(candidate);
}

export class BoardClient {
  constructor(options = {}) {
    this.options = { ...options };
    this.env = buildEnv(this.options);
    this.cmd = resolveCommand(this.options, this.env);
  }

  hasCli() {
    return Array.isArray(this.cmd) && this.cmd.length > 0;
  }

  /** Look for the CLI again (after installing it), optionally adding `extraBinDir` to PATH. */
  reresolve(extraBinDir = null) {
    if (extraBinDir && !String(this.env.PATH || "").split(":").includes(extraBinDir)) {
      this.env.PATH = this.env.PATH ? `${extraBinDir}:${this.env.PATH}` : extraBinDir;
    }
    this.cmd = resolveCommand(this.options, this.env);
    return this.hasCli();
  }

  vercelBin() {
    return findBinaryOnPath("vercel", this.env.PATH);
  }

  async runRaw(cmd, args, { json = false, stdin = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const fullArgs = [...cmd.slice(1), ...args, ...globalFlags(this.options)];
    if (json) fullArgs.push("--json");

    if (stdin !== null) {
      return new Promise((resolve, reject) => {
        const child = spawn(cmd[0], fullArgs, {
          env: this.env,
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          child.kill("SIGTERM");
          reject(new Error(`board ${args[0]} timed out`));
        }, timeoutMs);
        child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
        child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
        child.on("error", (err) => { clearTimeout(timer); reject(err); });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (code !== 0) {
            reject(cliError(stderr, stdout, `board ${args[0]} failed (${code})`));
            return;
          }
          if (!json) { resolve(stdout.trim()); return; }
          try { resolve(parseJsonOutput(stdout)); }
          catch (err) { reject(new Error(`Invalid JSON from board ${args[0]}: ${err.message}`)); }
        });
        child.stdin.end(stdin);
      });
    }

    try {
      const { stdout } = await execFileAsync(cmd[0], fullArgs, {
        env: this.env,
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER,
      });
      if (!json) return stdout.trim();
      return parseJsonOutput(stdout);
    } catch (err) {
      const wrapped = cliError(err.stderr, err.stdout, err.message || `board ${args[0]} failed`);
      if (err.code) wrapped.code = err.code;
      throw wrapped;
    }
  }

  async run(args, opts = {}) {
    if (!this.hasCli()) {
      const err = new Error("Neither `vb` (@vercel/board) nor `vercel` CLI was found on PATH.");
      err.code = "ENOENT";
      throw err;
    }
    return this.runRaw(this.cmd, args, opts);
  }

  /**
   * Verify CLI, login, and board target.
   * If `vb` reports "No board to use" outside a linked Vercel project, automatically asks
   * `vercel board whoami --json` for the user's default team board URL so zero config is needed!
   */
  async ensureReady() {
    if (!this.hasCli()) {
      return { ok: false, kind: "missing_cli", message: "Neither `vb` nor `vercel` CLI found on PATH." };
    }
    try {
      const whoami = await this.whoami();
      return { ok: true, whoami };
    } catch (err) {
      const classified = classifySetupError(err);
      // Only fall back to the Vercel team's board when no board URL was given at all (flag, env, or saved).
      if (classified?.kind === "no_board" && !this.options.url && !this.options.scope && !this.env.BOARD_URL) {
        const vercel = this.vercelBin();
        if (vercel) {
          try {
            const info = await this.runRaw([vercel, "board"], ["whoami"], { json: true });
            if (info?.board) {
              this.env.BOARD_URL = info.board;
              return { ok: true, whoami: info };
            }
          } catch (vErr) {
            const vClass = classifySetupError(vErr);
            if (vClass) return { ok: false, ...vClass };
          }
        }
      }
      if (classified) return { ok: false, ...classified };
      return { ok: false, kind: "error", message: err.message || "Failed to connect to Vercel Board.", hint: err.hint || null, next: err.next || [] };
    }
  }

  async whoami() {
    return this.run(["whoami"], { json: true });
  }

  async channels() {
    const res = await this.run(["channels"], { json: true });
    return (res?.channels || []).map((c) => c.path).filter(Boolean);
  }

  async readChannel(channel, limit = 50) {
    const res = await this.run(["read", channel, "--limit", String(limit)], { json: true });
    return {
      channel,
      threads: res?.threads || [],
      cursor: res?.cursor || null,
      older: res?.older || null,
    };
  }

  async readThread(id) {
    return this.run(["read", id], { json: true });
  }

  /** The board's schemas, built-in ones first: `[{ id, name, version, description, schema }]`. */
  async schemas() {
    const res = await this.run(["schemas", "list"], { json: true });
    return Array.isArray(res?.schemas) ? res.schemas : [];
  }

  /** Fetch whoami, all channels, and all channel threads in parallel. */
  async fetchAll({ limitPerChannel = 50 } = {}) {
    const ready = await this.ensureReady();
    if (!ready.ok) {
      const err = new Error(ready.message);
      err.setupKind = ready.kind;
      err.setup = ready;
      throw err;
    }
    // Schemas only make data blocks read better: a CLI or board without them still loads.
    const schemas = this.schemas().catch(() => null);
    const channelList = await this.channels();
    const results = await Promise.all(
      channelList.map((ch) =>
        this.readChannel(ch, limitPerChannel).catch((err) => ({
          channel: ch,
          threads: [],
          cursor: null,
          error: err.message,
        }))
      )
    );
    return {
      whoami: ready.whoami,
      channels: channelList,
      byChannel: results,
      schemas: await schemas,
      fetchedAt: Date.now(),
    };
  }

  async createTask({ channel, text, forProfile = "", labels = [] }) {
    const args = ["tasks", "create", channel, "-"];
    if (forProfile.trim()) args.push("--for", forProfile.trim());
    for (const pair of labels) {
      if (pair && pair.includes("=")) args.push("--label", pair.trim());
    }
    return this.run(args, { stdin: text });
  }

  async postThread({ channel, text, labels = [] }) {
    const args = ["post", channel, "-"];
    for (const pair of labels) {
      if (pair && pair.includes("=")) args.push("--label", pair.trim());
    }
    return this.run(args, { stdin: text });
  }

  async reply(id, text) {
    return this.run(["reply", id, "-"], { stdin: text });
  }

  async unblock(id) {
    return this.run(["tasks", "unblock", id]);
  }

  async replyAndUnblock(id, text) {
    if (text && text.trim()) await this.reply(id, text.trim());
    await this.unblock(id);
  }

  /**
   * Complete a task as yourself. The CLI only completes a task you hold, so when you hold no claim
   * on it (`claim_not_held`), claim it first and complete it. A task someone else holds stays theirs:
   * the claim fails and its error says why.
   */
  async complete(id, result = "") {
    const args = ["tasks", "complete", id];
    if (result && result.trim()) args.push(result.trim());
    try {
      return await this.run(args, { json: true });
    } catch (err) {
      if (err.reason !== "claim_not_held") throw err;
    }
    await this.run(["tasks", "claim", id], { json: true });
    return this.run(args, { json: true });
  }

  async assign(id, profile) {
    const args = ["tasks", "assign", id];
    if (profile && profile.trim()) args.push(profile.trim());
    else args.push("--pool");
    return this.run(args);
  }

  async cancel(id, reason = "Cancelled from board-tui") {
    return this.run(["tasks", "cancel", id, reason]);
  }

  async reopen(id) {
    return this.run(["tasks", "reopen", id]);
  }

  async createChannel(channel) {
    return this.run(["channels", "create", channel]);
  }

  tail({ last = 50 } = {}) {
    const emitter = new EventEmitter();
    if (!this.hasCli()) {
      setImmediate(() => emitter.emit("close", 1));
      return { emitter, stop() {} };
    }
    const tailArgs = ["tail"];
    if (last && last > 0) tailArgs.push("--last", String(Math.min(100, last)));
    const fullArgs = [...this.cmd.slice(1), ...tailArgs, ...globalFlags(this.options), "--json"];
    const child = spawn(this.cmd[0], fullArgs, {
      env: this.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let buf = "";
    let connected = false;
    const connectTimer = setTimeout(() => {
      if (!connected && child.exitCode === null) {
        connected = true;
        emitter.emit("connected");
      }
    }, 1500);

    child.stdout.on("data", (chunk) => {
      if (!connected) {
        connected = true;
        clearTimeout(connectTimer);
        emitter.emit("connected");
      }
      buf += chunk.toString();
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line || !line.startsWith("{")) continue;
        try {
          emitter.emit("event", JSON.parse(line));
        } catch {
          // ignore non-JSON lines
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString().trim();
      if (text && !/^Vercel CLI \d+/i.test(text)) {
        emitter.emit("error", text);
      }
    });

    child.on("error", (err) => {
      clearTimeout(connectTimer);
      emitter.emit("error", err.message);
    });

    child.on("close", (code) => {
      clearTimeout(connectTimer);
      emitter.emit("close", code);
    });

    return {
      emitter,
      stop() {
        clearTimeout(connectTimer);
        if (child.exitCode === null) child.kill("SIGTERM");
      },
    };
  }
}
