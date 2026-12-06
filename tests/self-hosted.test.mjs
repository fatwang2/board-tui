import test from "node:test";
import assert from "node:assert/strict";
import { createTestApp } from "tui";
import { BoardClient, classifySetupError, parseCliError } from "../src/board-client.js";
import { drawSetupScreen, offersVercelLogin } from "../src/views.js";

function renderSetupText(setup, columns = 100, rows = 30) {
  const app = createTestApp({
    columns,
    rows,
    view: (frame) => drawSetupScreen(frame, setup),
  });
  return app.screen().join("\n");
}

test("parseCliError keeps the CLI's reason, hint, and next steps", () => {
  const stderr = JSON.stringify({
    status: "error",
    reason: "login_required",
    message: "The board didn't accept your credentials.",
    hint: "Pass a token it accepts in BOARD_TOKEN, or unset it",
  });
  const info = parseCliError(stderr, "", "fallback");
  assert.equal(info.message, "The board didn't accept your credentials.");
  assert.equal(info.reason, "login_required");
  assert.equal(info.hint, "Pass a token it accepts in BOARD_TOKEN, or unset it");
  assert.equal(info.vercelLogin, false);

  const vercel = parseCliError(JSON.stringify({
    reason: "login_required",
    message: "You're not logged in to Vercel.",
    next: [{ instruction: "Log in", argv: ["vercel", "login"] }],
  }), "", "fallback");
  assert.deepEqual(vercel.next, ["Log in: vercel login"]);
  assert.equal(vercel.vercelLogin, true);

  assert.equal(parseCliError("Vercel CLI 68.0.0\nboom", "", "x").message, "boom");
});

test("a self-hosted credential error doesn't offer vercel login", () => {
  const err = Object.assign(new Error("The board didn't accept your credentials."), {
    reason: "login_required",
    hint: "Pass a token it accepts in BOARD_TOKEN, or unset it",
    next: [],
  });
  const setup = classifySetupError(err);
  assert.equal(setup.kind, "not_logged_in");
  assert.equal(offersVercelLogin(setup), false);
  const screen = renderSetupText(setup, 100, 30);
  assert.match(screen, /didn't accept your credentials/);
  assert.match(screen, /BOARD_TOKEN/);
  assert.doesNotMatch(screen, /l Run vercel login/);
});

test("a Vercel login error still offers vercel login", () => {
  const err = Object.assign(new Error("You're not logged in to Vercel."), { reason: "login_required", next: ["Log in: vercel login"], vercelLogin: true });
  const setup = classifySetupError(err);
  assert.equal(offersVercelLogin(setup), true);
  assert.match(renderSetupText(setup, 100, 30), /l Run vercel login/);
  // Plain-text errors from older CLIs keep the old behavior.
  assert.equal(offersVercelLogin(classifySetupError(new Error("Error: not logged in"))), true);
});

test("a board URL from the environment is passed through and not replaced", async () => {
  const client = new BoardClient({ bin: ["/bin/false"] });
  client.env.BOARD_URL = "http://127.0.0.1:1/api/board";
  client.env.BOARD_TOKEN = "t";
  client.whoami = async () => { throw new Error("No board to use"); };
  let fellBack = false;
  client.runRaw = async () => { fellBack = true; return { board: "https://api.vercel.com/x" }; };
  client.vercelBin = () => "/usr/bin/vercel";
  const ready = await client.ensureReady();
  assert.equal(ready.ok, false);
  assert.equal(ready.kind, "no_board");
  assert.equal(fellBack, false);
  assert.equal(client.env.BOARD_URL, "http://127.0.0.1:1/api/board");
  assert.equal(client.env.BOARD_TOKEN, "t");
});

test("complete claims a task you don't hold, and leaves someone else's alone", async () => {
  const calls = [];
  const client = new BoardClient({ bin: ["/bin/false"] });
  const held = new Set();
  const takenBy = { "16": "bot" };
  client.run = async (args) => {
    calls.push(args.slice(0, 3).join(" "));
    const [, verb, id] = args;
    if (verb === "complete" && !held.has(id)) throw Object.assign(new Error("no claim"), { reason: "claim_not_held" });
    if (verb === "claim" && takenBy[id]) throw Object.assign(new Error("Someone holds it."), { reason: "task_claimed" });
    if (verb === "claim") held.add(id);
    return {};
  };

  await client.complete("11", "done");
  assert.deepEqual(calls, ["tasks complete 11", "tasks claim 11", "tasks complete 11"]);

  calls.length = 0;
  held.add("13");
  await client.complete("13");
  assert.deepEqual(calls, ["tasks complete 13"]);

  calls.length = 0;
  await assert.rejects(client.complete("16"), /Someone holds it/);
  assert.deepEqual(calls, ["tasks complete 16", "tasks claim 16"]);
});
