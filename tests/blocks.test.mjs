import test from "node:test";
import assert from "node:assert/strict";
import {
  blockIds,
  blockSummary,
  blockView,
  findBlockFences,
  messageSegments,
  messageText,
  schemaRegistry,
} from "../src/blocks.js";
import { createTestApp } from "tui";
import { BoardClient } from "../src/board-client.js";
import { drawDashboard, drawThreadScreen, resolveTheme } from "../src/views.js";
import { itemTitle, normalizeActivity } from "../src/state.js";

const fence = (id, data) => "```json#" + id + "\n" + JSON.stringify(data, null, 2) + "\n```";

const chart = { title: "checkout p95, ms", x: ["mon", "tue", "wed"], y: [212, 208, 640] };
const decision = { ask: "roll back thursday's deploy?", options: ["roll back", "keep it"] };
const sha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

/** A message as `vb read --json` gives it: the fence stays in the text, the data in `blocks`. */
function message(text, blocks, extra = {}) {
  return {
    id: "msg_0b1c2d3e-0000-4000-8000-000000000001_1",
    channel: "ops",
    text,
    blocks,
    by: { profile: "claude" },
    author: { name: "claude" },
    createdAt: "2026-12-03T15:00:00.000Z",
    ...extra,
  };
}

test("findBlockFences finds top-level json# fences with their data and ranges", () => {
  const text = `p95 jumped\n\n${fence("chart@1", chart)}\n\nafter`;
  const [found, ...rest] = findBlockFences(text);
  assert.equal(rest.length, 0);
  assert.equal(found.id, "chart@1");
  assert.deepEqual(found.data, chart);
  assert.ok(text.slice(found.start, found.end).startsWith("```json#chart@1"));
  assert.ok(text.slice(found.start, found.end).endsWith("```"));
  assert.equal(text.slice(found.end), "\n\nafter");

  // Tilde fences count; a closing fence needs at least as many characters.
  assert.equal(findBlockFences('~~~~json#a@1\n{"k":1}\n~~~\n~~~~').length, 1);

  // Inside a longer fence it is that fence's text, not a block.
  assert.equal(findBlockFences("````md\n" + fence("chart@1", chart) + "\n````").length, 0);

  // Never closed, or not JSON: no data.
  assert.equal(findBlockFences("```json#chart@1\n{}").length, 0);
  assert.equal(findBlockFences("```json#chart@1\nnot json\n```")[0].data, undefined);

  // Other fences and inline code are not blocks.
  assert.equal(findBlockFences("```js\nconst a = 1\n```\n``json#x@1``").length, 0);
});

test("messageSegments only trusts fences that match the Board's own blocks", () => {
  const text = `p95 jumped\n\n${fence("chart@1", chart)}\n\n${fence("decision@1", decision)}`;
  const blocks = [
    { schema: "chart", version: 1, data: chart },
    { schema: "decision", version: 1, data: decision },
  ];
  const segs = messageSegments(message(text, blocks));
  assert.deepEqual(segs.map((s) => s.kind), ["text", "block", "text", "block"]);
  assert.equal(segs[1].block.schema, "chart");
  assert.equal(segs[3].block.schema, "decision");

  // A synced platform message has no blocks, so its fence stays text.
  assert.deepEqual(messageSegments(message(text, [])), [{ kind: "text", text }]);
  assert.deepEqual(messageSegments(message(text, undefined)), [{ kind: "text", text }]);

  // A fence the Board didn't count (different data) is skipped, the real one still matches.
  const shown = "````\n" + fence("chart@1", { title: "example" }) + "\n````";
  const quoted = `- see:\n  ${fence("chart@1", { title: "quoted" }).replaceAll("\n", "\n  ")}\n\n${fence("chart@1", chart)}`;
  for (const t of [`${shown}\n${fence("chart@1", chart)}`, quoted]) {
    const kinds = messageSegments(message(t, [blocks[0]])).filter((s) => s.kind === "block");
    assert.equal(kinds.length, 1);
    assert.deepEqual(kinds[0].block.data, chart);
  }

  assert.deepEqual(messageSegments(message("", [])), []);
});

test("messageText and blockSummary give one readable line per block", () => {
  const text = fence("chart@1", chart);
  assert.equal(messageText(message(text, [{ schema: "chart", version: 1, data: chart }])), "[chart@1] checkout p95, ms");
  assert.equal(blockSummary({ schema: "decision", version: 1, data: decision }), "[decision@1] roll back thursday's deploy?");
  assert.equal(blockSummary({ schema: "answer", version: 1, data: { choice: "roll back" } }), "[answer@1] roll back");
  assert.equal(blockSummary({ schema: "metrics", version: 2, data: { p95: 640 } }), "[metrics@2]");
  assert.equal(blockSummary({ schema: "git-commit", version: 1, data: { sha, title: "Fix checkout cache" } }), "[git-commit@1] a1b2c3d Fix checkout cache");
  assert.equal(
    blockSummary({ schema: "vercel-deployment", version: 1, data: { url: "https://shop-abc123.vercel.app", gitSha: sha } }),
    "[vercel-deployment@1] shop-abc123.vercel.app @ a1b2c3d",
  );
  // Plain text without blocks is unchanged.
  assert.equal(messageText(message("hello\nworld", [])), "hello\nworld");
  assert.equal(messageText(undefined), "");
});

test("blockView lays out fields, nesting, built-ins, and caps long data", () => {
  const view = blockView({
    schema: "sandbox",
    version: 1,
    data: { id: "sbx-1", ok: true, size: null, tags: ["a", "b"], meta: { region: "iad1" }, steps: [{ name: "build" }, "x"] },
  });
  assert.equal(view.title, "sandbox@1");
  assert.deepEqual(view.rows, [
    { depth: 0, key: "id", value: "sbx-1" },
    { depth: 0, key: "ok", value: "true" },
    { depth: 0, key: "size", value: "null" },
    { depth: 0, key: "tags", value: "a, b" },
    { depth: 0, key: "meta", value: "" },
    { depth: 1, key: "region", value: "iad1" },
    { depth: 0, key: "steps", value: "" },
    { depth: 1, key: "1.", value: "" },
    { depth: 2, key: "name", value: "build" },
    { depth: 1, key: "2.", value: "x" },
  ]);

  assert.deepEqual(blockView({ schema: "git-commit", version: 1, data: { sha, title: "Fix" } }).rows, [
    { depth: 0, key: "commit", value: "a1b2c3d" },
    { depth: 0, key: "title", value: "Fix" },
  ]);

  const big = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, i]));
  const capped = blockView({ schema: "big", version: 1, data: big });
  assert.equal(capped.rows.length, 39);
  assert.equal(capped.more, 21);
});

test("titles and activity use block summaries instead of raw fences", () => {
  const msg = message(fence("chart@1", chart), [{ schema: "chart", version: 1, data: chart }]);
  assert.equal(itemTitle({ message: msg }), "[chart@1] checkout p95, ms");

  const entry = normalizeActivity({ type: "message.posted", createdAt: msg.createdAt, message: msg });
  assert.equal(entry.summary, "[chart@1] checkout p95, ms");
  assert.ok(!entry.detail.includes("```"));
});

test("thread screen draws blocks as cards and the dashboard lists their summary", () => {
  const root = message(`p95 jumped\n\n${fence("chart@1", chart)}`, [{ schema: "chart", version: 1, data: chart }]);
  const reply = message(fence("decision@1", decision), [{ schema: "decision", version: 1, data: decision }], {
    id: "msg_0b1c2d3e-0000-4000-8000-000000000001_2",
    re: root.id,
  });

  const threadApp = createTestApp({
    columns: 80,
    rows: 30,
    view: (frame) => drawThreadScreen(frame, { message: root, replies: [reply] }, { scroll: 0 }),
  });
  const body = threadApp.screen();
  assert.ok(!body.some((l) => l.includes("```")), body.join("\n"));
  assert.ok(body.includes("  p95 jumped"));
  assert.ok(body.includes("  │ chart@1"));
  assert.ok(body.includes("  │ title  checkout p95, ms"));
  assert.ok(body.includes("  │ x      mon, tue, wed"));
  assert.ok(body.includes("  │ decision@1"));
  assert.ok(body.includes("  │ options  roll back, keep it"));

  for (const [columns, rows] of [[40, 12], [80, 30], [160, 40]]) {
    for (const mode of ["auto", "dark", "light"]) {
      const sized = createTestApp({
        columns,
        rows,
        theme: resolveTheme(mode),
        view: (frame) => drawThreadScreen(frame, { message: root, replies: [reply] }, { scroll: 0 }, {}, mode),
      });
      assert.equal(sized.screen().length, rows);
    }
  }

  const item = { message: root, replies: 1, last: reply };
  const state = {
    channels: ["ops"],
    items: [item],
    visible: [item],
    activities: [],
    visibleActivities: [],
    channel: null,
    view: "threads",
    taskFilter: "all",
    query: "",
    selectedKey: root.id,
    themeMode: "auto",
    now: Date.parse("2026-12-03T15:05:00Z"),
  };
  const dashApp = createTestApp({
    columns: 160,
    rows: 40,
    view: (frame) => drawDashboard(frame, state, {}),
  });
  const dash = dashApp.screen().join("\n");
  assert.ok(dash.includes("[decision@1] roll back"), dash);
  assert.ok(!dash.includes("```"));
});

// As `vb schemas list --json` gives them (trimmed).
const schemaList = [
  { id: "git-commit@1", name: "git-commit", version: 1, description: "A Git commit, by its full SHA and the first line of its message.", schema: { type: "object", properties: { sha: {}, title: {} } }, builtIn: true },
  { id: "chart@1", name: "chart", version: 1, description: "a bar chart", schema: { type: "object", properties: { title: { type: "string" }, x: {}, y: {} } }, builtIn: false },
  { id: "order@1", name: "order", version: 1, description: "", schema: { type: "object", properties: { zeta: { description: "last" }, alpha: {}, mid: {} } }, builtIn: false },
];

test("blockView orders fields as the schema does, and shows any data", () => {
  const registry = schemaRegistry(schemaList);
  assert.deepEqual([...registry.keys()], ["git-commit@1", "chart@1", "order@1"]);
  assert.equal(schemaRegistry(null).size, 0);

  // The schema's properties first, in its order, then fields it doesn't name.
  const block = { schema: "order", version: 1, data: { mid: "m", extra: "e", zeta: "z", alpha: 1 } };
  const view = blockView(block, registry.get("order@1"));
  assert.deepEqual(view.rows.map((r) => r.key), ["zeta", "alpha", "mid", "extra"]);
  assert.equal(view.description, undefined);
  // Without a schema: the data's own order.
  assert.deepEqual(blockView(block).rows.map((r) => r.key), ["mid", "extra", "zeta", "alpha"]);
  assert.equal(blockView({ schema: "chart", version: 1, data: chart }, registry.get("chart@1")).description, "a bar chart");

  assert.deepEqual(blockView({ schema: "empty", version: 1, data: {} }).rows, []);
  assert.deepEqual(blockView({ schema: "list", version: 1, data: ["a", "b"] }).rows, [{ depth: 0, key: "value", value: "a, b" }]);
  assert.deepEqual(blockView({ schema: "n", version: 1, data: 3 }).rows, [{ depth: 0, key: "value", value: "3" }]);

  const root = message("x", [{ schema: "chart", version: 1, data: chart }]);
  const rep = message("y", [{ schema: "chart", version: 1, data: chart }, { schema: "order", version: 1, data: {} }]);
  assert.deepEqual(blockIds([root, rep, message("z", undefined)]), ["chart@1", "order@1"]);
});

test("thread cards carry the schema's description, mark unknown schemas, show raw JSON, and attach OSC 8 links", () => {
  const deploy = { url: "https://shop-abc123.vercel.app", gitSha: sha };
  const root = message(`p95 jumped\n\n${fence("chart@1", chart)}\n\n${fence("vercel-deployment@1", deploy)}`, [
    { schema: "chart", version: 1, data: chart },
    { schema: "vercel-deployment", version: 1, data: deploy },
  ]);
  const reply = message(fence("decision@1", decision), [{ schema: "decision", version: 1, data: decision }], {
    id: "msg_0b1c2d3e-0000-4000-8000-000000000001_2",
    re: root.id,
  });
  const thread = { message: root, replies: [reply] };
  const schemas = schemaRegistry(schemaList);
  const makeApp = (ui, columns = 100, rows = 60, mode = "dark") =>
    createTestApp({
      columns,
      rows,
      theme: resolveTheme(mode),
      view: (frame) => drawThreadScreen(frame, thread, { scroll: 0, ...ui }, {}, mode),
    });

  // Before schemas load nothing is marked; after, known ones show description and unknown ones are marked.
  let body = makeApp({}).screen();
  assert.ok(body.includes("  │ chart@1"), body.join("\n"));
  assert.ok(body.includes("  │ decision@1"));

  const withSchemas = makeApp({ schemas });
  body = withSchemas.screen();
  assert.ok(body.includes("  │ chart@1  a bar chart"), body.join("\n"));
  assert.ok(body.includes("  │ decision@1  unknown schema"));
  assert.ok(body.includes("  │ vercel-deployment@1  unknown schema"));
  assert.ok(body.at(-1).includes("v JSON"));

  // URL cells carry native OSC 8 link metadata.
  const urlPos = withSchemas.find("https://shop-abc123.vercel.app");
  assert.ok(urlPos, "URL not found on screen");
  assert.equal(withSchemas.cell(urlPos.x, urlPos.y).link, "https://shop-abc123.vercel.app");

  // Raw: data as indented JSON, the same in every card.
  body = makeApp({ schemas, raw: true }).screen();
  assert.ok(body.includes("  │ chart@1  a bar chart"));
  assert.ok(body.includes('  │   "title": "checkout p95, ms",'), body.join("\n"));
  assert.ok(body.includes('  │     "mon",'));
  assert.ok(!body.some((l) => l.includes("  │ title  checkout")));
  assert.ok(body.at(-1).includes("v Fields"));

  // An empty block says so; a thread without blocks has no JSON toggle.
  const empty = message(fence("order@1", {}), [{ schema: "order", version: 1, data: {} }]);
  const emptyApp = createTestApp({
    columns: 80,
    rows: 20,
    view: (frame) => drawThreadScreen(frame, { message: empty, replies: [] }, { scroll: 0 }),
  });
  assert.ok(emptyApp.screen().some((l) => l.includes("│ no fields")));

  const plainApp = createTestApp({
    columns: 80,
    rows: 20,
    view: (frame) => drawThreadScreen(frame, { message: message("hi", []), replies: [] }, { scroll: 0 }),
  });
  assert.ok(!plainApp.screen().at(-1).includes("JSON"));

  // Renders cleanly across narrow and wide sizes.
  for (const columns of [40, 60, 100]) {
    for (const ui of [{ schemas }, { schemas, raw: true }]) {
      const sized = makeApp(ui, columns, 60);
      assert.equal(sized.screen().length, 60);
    }
  }
});

test("fetchAll brings the board's schemas along, and loads without them", async () => {
  const client = new BoardClient({ bin: ["/bin/false"] });
  client.ensureReady = async () => ({ ok: true, whoami: { user: "me" } });
  client.channels = async () => ["ops"];
  client.readChannel = async (channel) => ({ channel, threads: [] });
  client.schemas = async () => schemaList;
  assert.deepEqual((await client.fetchAll()).schemas, schemaList);

  client.schemas = async () => { throw new Error("unknown command schemas"); };
  const data = await client.fetchAll();
  assert.equal(data.schemas, null);
  assert.deepEqual(data.channels, ["ops"]);
});
