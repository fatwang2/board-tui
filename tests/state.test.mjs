import test from "node:test";
import assert from "node:assert/strict";
import {
  actorName,
  applyTailEvent,
  collectItems,
  filterActivities,
  filterItems,
  formatAge,
  itemState,
  needsYou,
  recordActivity,
  summarize,
} from "../src/state.js";

function makeItem({ id, channel = "app/work", text = "Task", state = "ready", forProfile = null, blocked = null, profile = "claude", createdAt = "2026-12-01T00:00:00Z", replies = 0 } = {}) {
  return {
    message: {
      id,
      channel,
      text,
      re: null,
      labels: state ? { "board.task": state, area: "web" } : { area: "web" },
      by: { actor: `user+${profile}`, profile },
      author: { name: profile, handle: `alice/${profile}` },
      createdAt,
      deleted: false,
      task: state
        ? { state, for: forProfile, blocked, claim: state === "claimed" ? { actor: `user+${profile}` } : null }
        : null,
    },
    replies,
    last: null,
  };
}

test("filterItems & sortItems handle tasks (with state filter) and threads (newest first)", () => {
  const items = [
    makeItem({ id: "m1", state: "completed", text: "Done one", createdAt: "2026-12-01T00:05:00Z" }),
    makeItem({ id: "m2", state: "ready", text: "Ready one", createdAt: "2026-12-01T00:04:00Z" }),
    makeItem({ id: "m3", state: "blocked", text: "Blocked question", blocked: { reason: "Ship A or B?" }, createdAt: "2026-12-01T00:01:00Z" }),
    makeItem({ id: "m4", state: "claimed", text: "In progress", createdAt: "2026-12-01T00:02:00Z" }),
    makeItem({ id: "m5", channel: "decisions", state: null, text: "Open decision thread", createdAt: "2026-12-01T00:03:00Z" }),
  ];

  const allTasks = filterItems(items, { view: "tasks", taskFilter: "all" });
  assert.deepEqual(allTasks.map((i) => i.message.id), ["m3", "m4", "m2", "m1"]);

  const openTasks = filterItems(items, { view: "tasks", taskFilter: "open" });
  assert.deepEqual(openTasks.map((i) => i.message.id), ["m3", "m4", "m2"]);

  const blockedTasks = filterItems(items, { view: "tasks", taskFilter: "blocked" });
  assert.deepEqual(blockedTasks.map((i) => i.message.id), ["m3"]);
  assert.equal(needsYou(items[2]), true);

  const readyTasks = filterItems(items, { view: "tasks", taskFilter: "ready" });
  assert.deepEqual(readyTasks.map((i) => i.message.id), ["m2"]);

  const assigned = makeItem({ id: "m6", state: "ready", forProfile: "vercel:user:abc123+reviewer" });
  assert.equal(actorName(assigned), "reviewer");

  const threads = filterItems(items, { view: "threads" });
  assert.deepEqual(threads.map((i) => i.message.id), ["m1", "m2", "m5", "m4", "m3"]);

  const searched = filterItems(items, { view: "tasks", query: "progress" });
  assert.deepEqual(searched.map((i) => i.message.id), ["m4"]);
});

test("summarize produces channel, state, and agent breakdowns", () => {
  const items = [
    makeItem({ id: "m1", channel: "app/work", state: "claimed", profile: "claude" }),
    makeItem({ id: "m2", channel: "app/work", state: "completed", profile: "codex" }),
    makeItem({ id: "m3", channel: "decisions", state: "blocked", profile: "agent-1" }),
  ];
  const s = summarize(items, ["decisions", "general", "app/work"], null, Date.parse("2026-12-01T00:10:00Z"));
  assert.equal(s.counts.active, 2);
  assert.equal(s.counts.needsYou, 1);
  assert.equal(s.counts.completed, 1);
  assert.equal(s.channelStats.find((c) => c.channel === "app/work").total, 2);
  assert.equal(s.agentStats.length, 3);
});

test("applyTailEvent updates roots, replies, and new channels live", () => {
  const initial = collectItems([{ channel: "general", threads: [makeItem({ id: "m1", channel: "general", state: "ready" })] }]);
  const channels = ["general"];

  const r1 = applyTailEvent(initial, channels, {
    type: "message.posted",
    message: { id: "m1_2", re: "m1", channel: "general", text: "working on it", createdAt: "2026-12-01T00:02:00Z", by: { profile: "claude" } },
  });
  assert.equal(r1.items[0].replies, 1);
  assert.equal(r1.items[0].last.id, "m1_2");

  const r2 = applyTailEvent(r1.items, r1.channels, {
    type: "message.posted",
    message: { id: "m2", re: null, channel: "app/work", text: "new task", task: { state: "ready" }, labels: { "board.task": "ready" }, createdAt: "2026-12-01T00:03:00Z" },
  });
  assert.equal(r2.items.length, 2);
  assert.ok(r2.channels.includes("app/work"));
  assert.equal(itemState(r2.items[0]), "ready");
});

test("applyTailEvent doesn't count replies the initial read already has", () => {
  const reply = (n, text = `reply ${n}`) => ({
    id: `m1_${n}`,
    re: "m1",
    channel: "general",
    text,
    createdAt: `2026-12-01T00:0${n}:00Z`,
    by: { profile: "claude" },
  });
  // As `vb read` gives it: three replies, the latest is m1_4.
  const read = { ...makeItem({ id: "m1", channel: "general", state: "ready" }), replies: 3, last: reply(4) };
  const posted = (msg) => ({ type: "message.posted", message: msg });
  const apply = (items, events) => events.reduce((acc, ev) => applyTailEvent(acc, ["general"], ev).items, items);

  // `vb tail --last 50` replays all three: nothing changes.
  let items = apply([read], [posted(reply(2)), posted(reply(3)), posted(reply(4))]);
  assert.equal(items[0].replies, 3);
  assert.equal(items[0].last.id, "m1_4");

  // A new reply counts once; the latest reply's edit refreshes it without counting.
  items = apply(items, [posted(reply(5)), { type: "message.edited", message: reply(5, "reply 5, edited") }]);
  assert.equal(items[0].replies, 4);
  assert.equal(items[0].last.text, "reply 5, edited");

  // An older reply's edit, and a reconnect replaying everything again, leave it as it is.
  const before = items;
  items = apply(items, [{ type: "message.edited", message: reply(3, "old, edited") }, posted(reply(2)), posted(reply(3)), posted(reply(4)), posted(reply(5))]);
  assert.equal(items[0].replies, 4);
  assert.equal(items[0].last.id, "m1_5");
  assert.equal(items, before);

  // A thread with no replies yet counts the first one.
  const fresh = apply([makeItem({ id: "m1", channel: "general" })], [posted(reply(1))]);
  assert.equal(fresh[0].replies, 1);
});

test("formatAge formats seconds, minutes, hours, days", () => {
  assert.equal(formatAge(42_000), "42s");
  assert.equal(formatAge(125_000), "2m 5s");
  assert.equal(formatAge(3_900_000), "1h 5m");
});

test("recordActivity deduplicates by cursor, sorts newest first, and filters cleanly", () => {
  let feed = [];
  const e1 = {
    cursor: "c1",
    type: "task.claimed",
    createdAt: "2026-12-01T00:01:00Z",
    actor: { name: "claude" },
    message: { id: "m1", re: null, channel: "app/work", text: "Fix checkout flow" },
  };
  const e2 = {
    cursor: "c2",
    type: "task.completed",
    createdAt: "2026-12-01T00:05:00Z",
    actor: { name: "claude" },
    payload: { result: "Fixed and tested" },
    message: { id: "m1", re: null, channel: "app/work", text: "Fix checkout flow" },
  };
  const e3 = {
    cursor: "c3",
    type: "message.posted",
    createdAt: "2026-12-01T00:03:00Z",
    actor: { name: "codex" },
    message: { id: "m2_2", re: "m2_1", channel: "board-tui/work", text: "Added Activity view" },
  };

  feed = recordActivity(feed, e1);
  feed = recordActivity(feed, e2);
  feed = recordActivity(feed, e3);
  feed = recordActivity(feed, e2);

  assert.equal(feed.length, 3);
  assert.deepEqual(feed.map((a) => a.cursor), ["c2", "c3", "c1"]);
  assert.equal(feed[0].label, "Done");
  assert.equal(feed[0].summary, "Fixed and tested");
  assert.equal(feed[1].label, "Reply");
  assert.equal(feed[1].rootId, "m2_1");

  const onlyApp = filterActivities(feed, { channel: "app/work" });
  assert.equal(onlyApp.length, 2);
  const searched = filterActivities(feed, { query: "activity" });
  assert.deepEqual(searched.map((a) => a.cursor), ["c3"]);
});
