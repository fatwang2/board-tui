import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isDevCheckout,
  mergeHandoffArgs,
  readHandoff,
  shouldAutoWatch,
  writeHandoff,
} from "../src/reload.js";

test("isDevCheckout and shouldAutoWatch distinguish local checkout vs node_modules install", () => {
  assert.equal(isDevCheckout("/tmp/dev/board-tui"), true);
  assert.equal(isDevCheckout("/usr/local/lib/node_modules/board-tui"), false);

  assert.equal(shouldAutoWatch({ packageRoot: "/usr/local/lib/node_modules/board-tui" }), false);
  assert.equal(shouldAutoWatch({ packageRoot: "/usr/local/lib/node_modules/board-tui", watch: true }), true);
  assert.equal(shouldAutoWatch({ packageRoot: "/tmp/dev/board-tui" }), true);
  assert.equal(shouldAutoWatch({ packageRoot: "/tmp/dev/board-tui", noWatch: true }), false);
});

test("mergeHandoffArgs replaces view/state/channel/theme cleanly and drops --new-task", () => {
  const merged = mergeHandoffArgs(
    ["--view", "tasks", "--state", "all", "--new-task", "--scope", "my-team"],
    { channel: "app/work", view: "activity", taskFilter: "blocked", theme: "light" }
  );
  assert.deepEqual(merged, [
    "--scope", "my-team",
    "--channel", "app/work",
    "--view", "activity",
    "--state", "blocked",
    "--theme", "light",
  ]);
});

test("writeHandoff and readHandoff round-trip and clean up the temp file", () => {
  const file = join(tmpdir(), `board-tui-test-handoff-${process.pid}.json`);
  writeHandoff(file, { channel: "board-tui/work", view: "tasks", taskFilter: "open", theme: "dark" });
  const loaded = readHandoff(file);
  assert.deepEqual(loaded, { channel: "board-tui/work", view: "tasks", taskFilter: "open", theme: "dark" });
  assert.equal(readHandoff(file), null);
});
