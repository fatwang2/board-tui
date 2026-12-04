import test from "node:test";
import assert from "node:assert/strict";
import {
  blockSummary,
  blockView,
  findBlockFences,
  messageSegments,
  messageText,
} from "../src/blocks.js";
import { PLAIN, cells, palette, renderDashboard, renderThreadScreen, strip } from "../src/format.js";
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

  const { lines } = renderThreadScreen({ message: root, replies: [reply] }, { scroll: 0 }, 80, 30, PLAIN);
  const body = lines.map((l) => l.trimEnd());
  assert.ok(!body.some((l) => l.includes("```")), body.join("\n"));
  assert.ok(body.includes("  p95 jumped"));
  assert.ok(body.includes("  │ chart@1"));
  assert.ok(body.includes("  │ title  checkout p95, ms"));
  assert.ok(body.includes("  │ x      mon, tue, wed"));
  assert.ok(body.includes("  │ decision@1"));
  assert.ok(body.includes("  │ options  roll back, keep it"));

  for (const [w, h] of [[40, 12], [80, 30], [160, 40]]) {
    for (const colors of [PLAIN, palette(true)]) {
      const res = renderThreadScreen({ message: root, replies: [reply] }, { scroll: 0 }, w, h, colors);
      for (const line of res.lines) assert.ok(cells(line) <= w, `overflow at ${w}: ${strip(line)}`);
    }
  }

  const item = { message: root, replies: 1, last: reply };
  const state = {
    channels: ["ops"],
    items: [item],
    visible: [item],
    channel: null,
    view: "threads",
    taskFilter: "all",
    query: "",
    selected: 0,
    scroll: 0,
    now: Date.parse("2026-12-03T15:05:00Z"),
  };
  const dash = renderDashboard(state, 160, 40, PLAIN).lines.join("\n");
  assert.ok(dash.includes("[decision@1] roll back"), dash);
  assert.ok(!dash.includes("```"));
});
