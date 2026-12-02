import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { findBinaryOnPath } from "./board-client.js";

/**
 * npm packages to install so board-tui has a Board CLI and a way to log in.
 * `vb` (@vercel/board) is the faster CLI; `vercel` provides both `vercel board` and `vercel login`,
 * which `vb` relies on for credentials. Only what's missing is listed, so nothing is installed twice.
 */
export function missingPackages(env = process.env) {
  const packages = [];
  if (!findBinaryOnPath("vercel", env.PATH)) packages.push("vercel");
  if (!findBinaryOnPath("vb", env.PATH)) packages.push("@vercel/board");
  return packages;
}

/** The manual command a user can copy for `packages`. */
export function manualInstallCommand(packages) {
  return `npm install -g ${packages.join(" ")}`;
}

/** Classify a failed `npm install -g` into a reason and a short hint. */
export function classifyInstallFailure({ code = null, error = null, stderr = "" } = {}) {
  const text = `${error?.code || ""} ${error?.message || ""} ${stderr}`;
  if (error?.code === "ENOENT" || /npm: command not found|no_npm/i.test(text)) {
    return { reason: "no_npm", hint: "npm was not found on PATH. Install Node.js (which includes npm) first." };
  }
  if (/EACCES|EPERM|permission denied/i.test(text)) {
    return {
      reason: "permission",
      hint: "npm has no permission to write its global folder. Use a Node version manager (nvm, fnm, volta) or fix npm's global prefix, then retry.",
    };
  }
  if (/ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|network|socket hang up|fetch failed/i.test(text)) {
    return { reason: "network", hint: "npm couldn't reach the registry. Check your network or proxy settings, then retry." };
  }
  return { reason: "unknown", hint: code != null ? `npm exited with code ${code}.` : "npm install failed." };
}

/**
 * Run `npm install -g <packages>`, streaming npm's output to this terminal while keeping stderr
 * to classify a failure. Resolves `{ ok, code, stderr, error }`; never rejects.
 */
export function runInstall({ npm, packages, env = process.env, stderr = process.stderr }) {
  return new Promise((resolve) => {
    let errText = "";
    let child;
    try {
      child = spawn(npm, ["install", "-g", ...packages], { env, stdio: ["ignore", "inherit", "pipe"] });
    } catch (error) {
      resolve({ ok: false, code: null, stderr: "", error });
      return;
    }
    child.stderr.on("data", (chunk) => {
      errText += chunk;
      if (errText.length > 64_000) errText = errText.slice(-32_000);
      stderr.write(chunk);
    });
    child.on("error", (error) => resolve({ ok: false, code: null, stderr: errText, error }));
    child.on("close", (code) => resolve({ ok: code === 0, code, stderr: errText, error: null }));
  });
}

/** npm's global bin directory, for when it isn't on PATH yet (e.g. a fresh prefix). */
export function npmGlobalBin(npm, env = process.env) {
  try {
    const res = spawnSync(npm, ["prefix", "-g"], { env, encoding: "utf8", timeout: 10_000 });
    const prefix = String(res.stdout || "").trim();
    if (res.status !== 0 || !prefix) return null;
    return process.platform === "win32" ? prefix : join(prefix, "bin");
  } catch {
    return null;
  }
}
