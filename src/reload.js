// Helpers for in-place reload (`R`) and dev-only auto-reload (`--watch` or local source checkout).
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { sep } from "node:path";

export const RELOAD_EXIT_CODE = 75;

/** Published npm global/local installs live inside `node_modules`; local checkouts do not. */
export function isDevCheckout(packageRoot) {
  try {
    const real = realpathSync(packageRoot);
    return !real.split(sep).includes("node_modules");
  } catch {
    return !String(packageRoot).split(sep).includes("node_modules");
  }
}

export function shouldAutoWatch({ packageRoot, watch = false, noWatch = false }) {
  if (noWatch) return false;
  if (watch) return true;
  return isDevCheckout(packageRoot);
}

/** Merge saved UI state into CLI worker argv without duplicating flags. */
export function mergeHandoffArgs(baseArgs, handoff) {
  const valueFlags = new Set(["--channel", "--view", "--state", "--theme"]);
  const stripped = [];
  for (let i = 0; i < baseArgs.length; i++) {
    const arg = baseArgs[i];
    if (arg === "--new-task") continue; // never reopen New Task modal after reload
    if (valueFlags.has(arg)) {
      i += 1; // skip old value
      continue;
    }
    stripped.push(arg);
  }
  if (handoff?.channel) stripped.push("--channel", handoff.channel);
  if (handoff?.view) stripped.push("--view", handoff.view);
  if (handoff?.taskFilter) stripped.push("--state", handoff.taskFilter);
  if (handoff?.theme) stripped.push("--theme", handoff.theme);
  return stripped;
}

export function writeHandoff(filePath, data) {
  if (!filePath) return;
  try {
    writeFileSync(filePath, JSON.stringify(data), "utf8");
  } catch {
    // best-effort handoff
  }
}

export function readHandoff(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  } finally {
    try { rmSync(filePath, { force: true }); } catch {}
  }
}
