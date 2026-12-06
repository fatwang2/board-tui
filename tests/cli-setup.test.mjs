import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestApp } from "tui";
import { classifyInstallFailure, manualInstallCommand, missingPackages, runInstall } from "../src/cli-setup.js";
import { drawSetupScreen } from "../src/views.js";

function binDir(names) {
  const dir = mkdtempSync(join(tmpdir(), "board-tui-bin-"));
  for (const name of names) {
    const file = join(dir, name);
    writeFileSync(file, "#!/bin/sh\nexit 0\n");
    chmodSync(file, 0o755);
  }
  return dir;
}

function renderSetupText(setup, columns = 100, rows = 30) {
  const app = createTestApp({
    columns,
    rows,
    view: (frame) => drawSetupScreen(frame, setup),
  });
  return app.screen().join("\n");
}

test("missingPackages lists only what isn't installed", () => {
  // node's own directory is always searched, so these checks only hold where it has neither binary.
  const both = binDir(["vercel", "vb"]);
  assert.deepEqual(missingPackages({ PATH: both }), []);
  const onlyVb = binDir(["vb"]);
  const res = missingPackages({ PATH: onlyVb });
  assert.ok(!res.includes("@vercel/board"));
  const onlyVercel = binDir(["vercel"]);
  assert.ok(!missingPackages({ PATH: onlyVercel }).includes("vercel"));
});

test("manualInstallCommand joins packages", () => {
  assert.equal(manualInstallCommand(["vercel", "@vercel/board"]), "npm install -g vercel @vercel/board");
});

test("classifyInstallFailure recognizes common npm failures", () => {
  assert.equal(classifyInstallFailure({ error: { code: "ENOENT" } }).reason, "no_npm");
  assert.equal(classifyInstallFailure({ code: 243, stderr: "npm error code EACCES\nnpm error syscall mkdir" }).reason, "permission");
  assert.equal(classifyInstallFailure({ code: 1, stderr: "npm error code ENOTFOUND\nnpm error network request failed" }).reason, "network");
  const other = classifyInstallFailure({ code: 7, stderr: "something else" });
  assert.equal(other.reason, "unknown");
  assert.match(other.hint, /7/);
});

test("runInstall reports success, failure, and a missing npm", async () => {
  const dir = mkdtempSync(join(tmpdir(), "board-tui-npm-"));
  const fake = join(dir, "npm");
  writeFileSync(fake, '#!/bin/sh\nif [ "$3" = "bad" ]; then echo "npm error code EACCES" >&2; exit 243; fi\necho installed "$@"\n');
  chmodSync(fake, 0o755);
  const sink = { write() {} };
  const ok = await runInstall({ npm: fake, packages: ["good"], stderr: sink });
  assert.equal(ok.ok, true);
  const bad = await runInstall({ npm: fake, packages: ["bad"], stderr: sink });
  assert.equal(bad.ok, false);
  assert.equal(classifyInstallFailure(bad).reason, "permission");
  const missing = await runInstall({ npm: join(dir, "nope"), packages: ["x"], stderr: sink });
  assert.equal(missing.ok, false);
  assert.equal(classifyInstallFailure(missing).reason, "no_npm");
});

test("setup screen offers install and shows failures with the manual command", () => {
  const offer = renderSetupText({ kind: "missing_cli", packages: ["@vercel/board"] }, 100, 30);
  assert.match(offer, /Press i to install/);
  assert.match(offer, /npm install -g @vercel\/board/);
  assert.match(offer, /i Install/);

  const failed = renderSetupText({
    kind: "missing_cli",
    packages: ["vercel", "@vercel/board"],
    install: { status: "failed", reason: "permission", hint: "npm has no permission" },
  }, 100, 30);
  assert.match(failed, /Install failed \(permission\)/);
  assert.match(failed, /npm install -g vercel @vercel\/board/);
});
