import test from "node:test";
import assert from "node:assert/strict";
import { createTestApp } from "tui";
import { createAgent } from "tui/agent";
import { classifySetupError } from "../src/board-client.js";
import { filterActivities, filterItems } from "../src/state.js";
import { createBoardState } from "../src/tui.js";
import {
  createBoardView,
  drawDashboard,
  drawSetupScreen,
  drawThreadScreen,
  nextThemeMode,
  resolveTheme,
} from "../src/views.js";

const sampleTask = {
  message: {
    id: "msg_6fffc95c-250d-433e-bb87-1161a8eec296_1",
    channel: "app/work",
    text: "Sync quote provider updates across web and CLI clients.\n\n- Update `web/`\n- Verify **CLI** tests",
    re: null,
    labels: { area: "web", "board.task": "blocked" },
    by: { profile: "claude" },
    author: { name: "claude", handle: "alice/claude" },
    createdAt: "2026-11-30T15:39:40.684Z",
    task: {
      state: "blocked",
      for: "claude",
      blocked: { kind: "needs_input", reason: "Should we bump the minor version in README as well?" },
      claim: null,
      result: null,
    },
  },
  replies: 2,
  last: {
    id: "msg_6fffc95c-250d-433e-bb87-1161a8eec296_3",
    text: "Code updated and unit tests pass; awaiting confirmation on README version.",
    by: { profile: "claude" },
    createdAt: "2026-11-30T15:50:33.617Z",
  },
};

const sampleTask2 = {
  message: {
    id: "msg_11111111-250d-433e-bb87-1161a8eec296_1",
    channel: "decisions",
    text: "Adopt vercel-labs/tui for board-tui",
    re: null,
    labels: { "board.task": "ready" },
    by: { profile: "codex" },
    author: { name: "codex" },
    createdAt: "2026-11-30T16:00:00.000Z",
    task: { state: "ready", for: "codex", claim: null, result: null },
  },
  replies: 0,
  last: null,
};

const sampleActivity = {
  cursor: "c1",
  type: "task.completed",
  label: "Done",
  tone: "up",
  channel: "board-tui/work",
  rootId: sampleTask.message.id,
  messageId: sampleTask.message.id,
  actor: "codex",
  summary: "Shipped V1 with full unit test coverage",
  detail: "Shipped V1 with full unit test coverage and dark/light themes.",
  rootText: "Deliver board-tui V1",
  createdMs: Date.parse("2026-12-01T00:04:00Z"),
};

function makeHarness({ columns = 120, rows = 32, items = [sampleTask, sampleTask2], activities = [sampleActivity] } = {}) {
  const state = createBoardState({ view: "tasks" });
  state.whoami = { handle: "alice" };
  state.channels = ["decisions", "general", "app/work", "board-tui/work"];
  state.items = items;
  state.activities = activities;
  state.loading = false;
  state.live = true;
  state.fetchedAt = Date.parse("2026-12-01T00:05:00Z");
  state.now = Date.parse("2026-12-01T00:05:00Z");

  const recompute = () => {
    state.visible = filterItems(state.items, {
      channel: state.channel,
      view: state.view,
      taskFilter: state.taskFilter,
      query: state.query,
    });
    state.visibleActivities = filterActivities(state.activities, {
      channel: state.channel,
      query: state.query,
    });
    const keys = state.view === "activity"
      ? state.visibleActivities.map((ev, idx) => ev.cursor || `${ev.rootId}:${idx}`)
      : state.visible.map((it) => it.message.id);
    if (!keys.includes(state.selectedKey)) state.selectedKey = keys[0] ?? "";
  };
  recompute();

  const events = [];
  const currentItem = () => {
    if (state.mode === "thread" && state.thread.data?.message) {
      return { message: state.thread.data.message, replies: (state.thread.data.replies || []).length };
    }
    if (state.view === "activity") {
      const ev = state.visibleActivities.find((a) => a.cursor === state.selectedKey);
      return ev ? state.items.find((it) => it.message.id === ev.rootId) || null : null;
    }
    return state.visible.find((it) => it.message.id === state.selectedKey) || state.visible[0] || null;
  };

  const actions = {
    currentItem,
    canOpenRex: () => false,
    setChannel: (ch) => { state.channel = ch; recompute(); },
    setView: (v) => { state.view = v; recompute(); },
    setTaskFilter: (tf) => { state.taskFilter = tf; recompute(); },
    setQuery: (q) => { state.query = q; recompute(); },
    openRow: () => {
      const item = currentItem();
      if (!item) return;
      state.mode = "thread";
      state.thread = {
        id: item.message.id,
        data: { message: item.message, replies: item.last ? [item.last] : [] },
        loading: false,
        scroll: 0,
        maxScroll: 0,
        error: "",
        notice: "",
        raw: false,
      };
      events.push(["open", item.message.id]);
    },
    openNewTask: (plain) => {
      state.modal = {
        kind: plain ? "new-thread" : "new-task",
        title: plain ? "New Thread" : "New Task",
        subtitle: "Create a task in the queue",
        fields: [
          { key: "text", label: "Task brief", value: "", placeholder: "Brief…", multiline: true },
          { key: "channel", label: "Channel", value: state.channel || "app/work", placeholder: "app/work" },
        ],
        error: "",
      };
    },
    openReply: () => {
      const item = currentItem();
      if (!item) return;
      state.modal = {
        kind: "reply",
        targetId: item.message.id,
        title: "Reply to Thread",
        fields: [{ key: "text", label: "Reply", value: "", multiline: true }],
        error: "",
      };
    },
    openUnblock: () => events.push(["unblock"]),
    openAssign: () => events.push(["assign"]),
    openComplete: () => events.push(["complete"]),
    copyCurrentId: (frame) => {
      const item = currentItem();
      if (item) frame.copy(item.message.id);
    },
    toggleTheme: () => { state.themeMode = nextThemeMode(state.themeMode); },
    refresh: () => events.push(["refresh"]),
    reload: () => events.push(["reload"]),
    quit: () => events.push(["quit"]),
    closeModal: () => { state.modal = null; },
    submitModal: () => {
      const vals = Object.fromEntries(state.modal.fields.map((f) => [f.key, f.value]));
      events.push(["submit", state.modal.kind, vals]);
      state.modal = null;
    },
    runAction: (id, frame) => {
      events.push(["action", id]);
      if (id === "new-task") actions.openNewTask(false);
      else if (id === "copy-id") actions.copyCurrentId(frame);
      else if (id === "theme") actions.toggleTheme();
    },
  };

  const { view, keys } = createBoardView(state, actions);
  const app = createTestApp({
    columns,
    rows,
    mouse: true,
    theme: resolveTheme(state.themeMode),
    view,
    keys,
  });
  return { app, state, events };
}

test("dashboard renders across narrow to wide sizes and all theme modes", () => {
  const sizes = [
    [48, 18],
    [72, 22],
    [100, 28],
    [144, 36],
  ];
  for (const [columns, rows] of sizes) {
    for (const mode of ["auto", "dark", "light"]) {
      const state = createBoardState({ view: "tasks", theme: mode });
      state.whoami = { handle: "alice" };
      state.channels = ["decisions", "general", "app/work"];
      state.items = [sampleTask, sampleTask2];
      state.visible = [sampleTask, sampleTask2];
      state.loading = false;
      state.live = true;
      const app = createTestApp({
        columns,
        rows,
        theme: resolveTheme(mode),
        view: (frame) => drawDashboard(frame, state, {}),
      });
      const lines = app.screen();
      assert.equal(lines.length, rows);
      assert.ok(lines[0].includes("VERCEL BOARD"), lines[0]);
      assert.ok(lines.join("\n").includes("Sync quote provider"), `missing row at ${columns}x${rows}`);
    }
  }
});

test("activity view renders cleanly across terminal sizes", () => {
  for (const [columns, rows] of [[48, 18], [80, 24], [120, 30], [144, 36]]) {
    const { app, state } = makeHarness({ columns, rows });
    state.view = "activity";
    app.frame.redraw();
    const text = app.screen().join("\n");
    assert.ok(text.includes("Shipped V1"), `missing activity at ${columns}x${rows}`);
  }
});

test("table starts focused, navigates rows, opens thread on Enter, copies ID, and returns on Esc", () => {
  const { app, state, events } = makeHarness({ columns: 120, rows: 32 });
  assert.equal(app.focused(), "items/content");
  assert.equal(state.selectedKey, sampleTask.message.id);

  // Move to second row and check preview updates
  app.press("down");
  assert.equal(state.selectedKey, sampleTask2.message.id);
  assert.ok(app.screen().join("\n").includes("Adopt vercel-labs/tui"));

  // Copy thread ID via Ctrl+Y
  app.press("ctrl+y");
  assert.deepEqual(app.copied(), [sampleTask2.message.id]);

  // Open thread with Enter
  app.press("enter");
  assert.equal(state.mode, "thread");
  assert.deepEqual(events[0], ["open", sampleTask2.message.id]);
  assert.equal(app.focused(), "thread-scroll/viewport");

  // Back to dashboard with Esc
  app.press("escape");
  assert.equal(state.mode, "dashboard");
  assert.equal(app.focused(), "items/content");
});

test("live filter Input filters table in real time and Esc clears back to table", () => {
  const { app, state } = makeHarness();
  app.press("ctrl+f");
  assert.equal(app.focused(), "search/field");

  app.type("vercel-labs");
  assert.equal(state.query, "vercel-labs");
  assert.equal(state.visible.length, 1);
  assert.equal(state.visible[0].message.id, sampleTask2.message.id);

  app.press("escape");
  assert.equal(state.query, "");
  assert.equal(state.visible.length, 2);
  assert.equal(app.focused(), "items/content");
});

test("Ctrl+K opens Actions Dialog and Ctrl+B opens New Task Dialog with multiline CJK Textarea", () => {
  const { app, state, events } = makeHarness();

  // Open Actions command palette and run New Task (first item)
  app.press("ctrl+k");
  assert.equal(state.actionsOpen, true);
  assert.equal(app.focused(), "actions/content");
  app.press("enter");
  assert.equal(state.actionsOpen, false);
  assert.equal(state.modal?.kind, "new-task");

  // First focused field is the multiline Task brief Textarea
  assert.equal(app.focused(), "modal-text/field");
  app.type("第一行任务描述");
  app.press("enter"); // newline in multi-field dialog (submitShortcut: "mod+enter")
  app.type("Second line");
  // Tab to Channel Input and submit with Enter
  app.press("tab");
  assert.equal(app.focused(), "modal-channel/field");
  app.press("enter");

  assert.equal(state.modal, null);
  const submit = events.find((e) => e[0] === "submit");
  assert.ok(submit);
  assert.equal(submit[1], "new-task");
  assert.equal(submit[2].text, "第一行任务描述\nSecond line");
  assert.equal(submit[2].channel, "app/work");
});

test("thread view renders Markdown cleanly and supports setup screen states", () => {
  const threadApp = createTestApp({
    columns: 100,
    rows: 24,
    view: (frame) => drawThreadScreen(frame, { message: sampleTask.message, replies: [sampleTask.last] }, { scroll: 0 }),
  });
  const screen = threadApp.screen().join("\n");
  assert.ok(screen.includes("Sync quote provider updates"));
  assert.ok(screen.includes("• Update web/"));
  assert.ok(screen.includes("Verify CLI tests"));

  assert.equal(classifySetupError({ code: "ENOENT", message: "spawn vb ENOENT" }).kind, "missing_cli");
  assert.equal(classifySetupError(new Error("You're not logged in to Vercel.")).kind, "not_logged_in");
  assert.equal(classifySetupError(new Error("No board to use.")).kind, "no_board");
  assert.equal(classifySetupError(new Error("Temporary 503")), null);

  for (const kind of ["missing_cli", "not_logged_in", "no_board", "error"]) {
    const setupApp = createTestApp({
      columns: 80,
      rows: 24,
      view: (frame) => drawSetupScreen(frame, { kind, message: "Test error" }),
    });
    assert.equal(setupApp.screen().length, 24);
  }
});

test("MCP agent driver can snapshot components and act on board-tui", () => {
  const { app, state } = makeHarness();
  const agent = createAgent(app);

  const snap = agent.snapshot();
  const refs = snap.components.map((c) => c.ref);
  assert.ok(refs.includes("items"), refs.join(", "));
  assert.ok(refs.includes("channels"), refs.join(", "));
  assert.ok(refs.includes("views"), refs.join(", "));
  assert.ok(refs.includes("search"), refs.join(", "));

  // Agent switches channel via Tabs and selects a row in Table
  const res = agent.act({
    steps: [
      { ref: "channels", action: "open", args: ["decisions"] },
      { ref: "items", action: "select", args: [sampleTask2.message.id] },
    ],
  });
  assert.equal(res.error, "");
  assert.equal(state.channel, "decisions");
  assert.equal(state.mode, "thread");
  assert.equal(state.thread.id, sampleTask2.message.id);
});

test("board-tui mcp speaks JSON-RPC initialize and exposes snapshot/act tools", async () => {
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { dirname, resolve } = await import("node:path");
  const entry = resolve(dirname(fileURLToPath(import.meta.url)), "..", "bin", "board-tui.js");

  const child = spawn(process.execPath, [entry, "mcp"], { stdio: ["pipe", "pipe", "pipe"] });
  const lines = [];
  let buf = "";
  const waitForLines = (count) =>
    new Promise((resolveWait, rejectWait) => {
      const timer = setTimeout(() => rejectWait(new Error(`timed out waiting for ${count} lines; got ${lines.length}`)), 5000);
      const onData = (chunk) => {
        buf += chunk.toString("utf8");
        let idx = buf.indexOf("\n");
        while (idx >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) lines.push(JSON.parse(line));
          idx = buf.indexOf("\n");
        }
        if (lines.length >= count) {
          clearTimeout(timer);
          child.stdout.off("data", onData);
          resolveWait(lines.slice(0, count));
        }
      };
      child.stdout.on("data", onData);
    });

  try {
    const done = waitForLines(2);
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    const [init, tools] = await done;
    assert.equal(init.id, 1);
    assert.equal(init.result.serverInfo.name, "board-tui");
    assert.equal(tools.id, 2);
    assert.deepEqual(tools.result.tools.map((t) => t.name), ["snapshot", "act"]);
  } finally {
    child.kill();
  }
});
