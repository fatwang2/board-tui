import test from "node:test";
import assert from "node:assert/strict";
import {
  PLAIN,
  cells,
  fit,
  palette,
  renderDashboard,
  renderModalOverlay,
  renderSetupScreen,
  renderThreadScreen,
  screenFrame,
  strip,
  wrap,
} from "../src/format.js";
import { classifySetupError } from "../src/board-client.js";
import { parseKeys } from "../src/tui.js";

const sampleItem = {
  message: {
    id: "msg_6fffc95c-250d-433e-bb87-1161a8eec296_1",
    channel: "app/work",
    text: "Sync quote provider updates across web and CLI clients.\nScope: web/ and cli/.",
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

test("cells, fit, and wrap measure CJK wide characters accurately", () => {
  assert.equal(cells("abc"), 3);
  assert.equal(cells("中文"), 4);
  assert.equal(cells("中a文"), 5);
  assert.ok(cells(fit("这是一个很长的中文标题用于测试截断效果", 12)) <= 12);
  for (const line of wrap("这是一个很长的中文段落，用来验证没有空格时也能正确按宽度换行。", 16)) {
    assert.ok(cells(line) <= 16, `line overflowed: ${line} (${cells(line)})`);
  }
});

test("screenFrame keeps a full last row's corner and clears what's below", () => {
  // A last row that fills the screen ends the frame: nothing after it clears its last cell.
  const full = screenFrame(["top", "x".repeat(9) + "end"], 12, 2);
  assert.equal(full, "\x1b[Htop\x1b[K\r\nxxxxxxxxxend");
  // Fewer lines than rows: the rest is cleared from the start of the next row.
  assert.equal(screenFrame(["a", "b".repeat(12)], 12, 4), "\x1b[Ha\x1b[K\r\nbbbbbbbbbbbb\r\n\x1b[J");
  // Wide characters count as two cells.
  assert.equal(screenFrame(["中文中文中文"], 12, 1), "\x1b[H中文中文中文");
});

test("renderDashboard fits strictly within every pane size (narrow mobile to 144x36)", () => {
  const sizes = [
    [48, 18],
    [72, 22],
    [100, 28],
    [144, 36],
  ];
  const state = {
    whoami: { handle: "alice" },
    channels: ["decisions", "general", "app/work"],
    items: [sampleItem],
    visible: [sampleItem],
    channel: null,
    view: "tasks",
    taskFilter: "all",
    query: "",
    selected: 0,
    scroll: 0,
    loading: false,
    live: true,
    fetchedAt: Date.parse("2026-12-01T00:00:00Z"),
    now: Date.parse("2026-12-01T00:05:00Z"),
    notice: "",
    error: "",
  };

  for (const [w, h] of sizes) {
    for (const colors of [PLAIN, palette(true), palette(false)]) {
      const { lines, regions } = renderDashboard(state, w, h, colors);
      assert.ok(lines.length <= h, `height overflow at ${w}x${h}`);
      for (const line of lines) {
        assert.ok(cells(line) <= w, `width overflow at ${w}x${h}: ${cells(line)} > ${w} | ${strip(line)}`);
      }
      assert.ok(regions.length > 0);
    }
  }
});

test("renderThreadScreen and renderModalOverlay fit within bounds", () => {
  const threadData = {
    message: sampleItem.message,
    replies: [sampleItem.last],
  };
  const { lines } = renderThreadScreen(threadData, { scroll: 0, loading: false }, 110, 30, palette(true));
  assert.ok(lines.length <= 30);
  for (const line of lines) assert.ok(cells(line) <= 110);

  const withModal = renderModalOverlay(
    lines,
    {
      title: "New Task",
      subtitle: "Create a task in app/work",
      fields: [
        { key: "channel", label: "Channel", value: "app/work" },
        { key: "text", label: "Task brief", value: "Verify CJK input 中文测试" },
      ],
      focus: 1,
    },
    110,
    30,
    palette(true)
  );
  assert.equal(withModal.length, 30);
  for (const line of withModal) assert.ok(cells(line) <= 110);
});

test("renderDashboard activity view fits strictly within every pane size", () => {
  const activity = {
    cursor: "c1",
    type: "task.completed",
    label: "Done",
    tone: "up",
    channel: "board-tui/work",
    rootId: sampleItem.message.id,
    messageId: sampleItem.message.id,
    actor: "codex",
    summary: "Shipped V1 with full unit test coverage",
    detail: "Shipped V1 with full unit test coverage and dark/light themes.",
    rootText: "Deliver board-tui V1",
    createdMs: Date.parse("2026-12-01T00:04:00Z"),
  };
  const state = {
    whoami: { handle: "alice" },
    channels: ["decisions", "general", "app/work", "board-tui/work"],
    items: [sampleItem],
    visible: [sampleItem],
    activities: [activity],
    visibleActivities: [activity],
    channel: null,
    view: "activity",
    query: "",
    selected: 0,
    scroll: 0,
    loading: false,
    live: true,
    fetchedAt: Date.parse("2026-12-01T00:05:00Z"),
    now: Date.parse("2026-12-01T00:05:00Z"),
    notice: "",
    error: "",
  };
  for (const [w, h] of [[48, 18], [80, 24], [120, 30], [144, 36]]) {
    const { lines } = renderDashboard(state, w, h, palette(true));
    assert.ok(lines.length <= h, `activity height overflow at ${w}x${h}`);
    for (const line of lines) {
      assert.ok(cells(line) <= w, `activity width overflow at ${w}x${h}: ${cells(line)} > ${w}`);
    }
  }
});

test("classifySetupError and renderSetupScreen handle onboarding states cleanly", () => {
  assert.equal(classifySetupError({ code: "ENOENT", message: "spawn vb ENOENT" }).kind, "missing_cli");
  assert.equal(classifySetupError(new Error("You're not logged in to Vercel.")).kind, "not_logged_in");
  assert.equal(classifySetupError(new Error("No board to use.")).kind, "no_board");
  assert.equal(classifySetupError(new Error("Temporary 503")), null);

  for (const kind of ["missing_cli", "not_logged_in", "no_board", "error"]) {
    const lines = renderSetupScreen({ kind, message: "Test error" }, 80, 24, palette(true));
    assert.ok(lines.length <= 24);
    for (const line of lines) assert.ok(cells(line) <= 80);
  }
});

test("parseKeys handles arrows, tabs, mouse clicks, wheel, and CJK text", () => {
  const parsed = parseKeys("\x1b[A\x1b[B\t\x1b[Z\x1b[<0;12;5M\x1b[<64;1;1M中文");
  assert.deepEqual(parsed, [
    { name: "up" },
    { name: "down" },
    { name: "tab" },
    { name: "shift-tab" },
    { name: "click", x: 11, y: 4 },
    { name: "up" },
    { name: "text", text: "中" },
    { name: "text", text: "文" },
  ]);
});
