// Pure state normalization, filtering, sorting, and dashboard KPI summaries.
import { messageText } from "./blocks.js";

export const VIEWS = [
  { id: "activity", label: "Activity" },
  { id: "tasks", label: "Tasks" },
  { id: "threads", label: "Threads" },
];

export const TASK_FILTERS = [
  { id: "all", label: "All" },
  { id: "open", label: "Open" },
  { id: "blocked", label: "Needs you" },
  { id: "ready", label: "Ready" },
];

/** Canonical state for an item (task state or "thread" for plain discussions). */
export function itemState(item) {
  const taskState = item?.message?.task?.state || item?.message?.labels?.["board.task"];
  return taskState || "thread";
}

export function isTask(item) {
  return Boolean(item?.message?.task || item?.message?.labels?.["board.task"]);
}

export function isActive(item) {
  const st = itemState(item);
  return st === "claimed" || st === "blocked" || st === "ready" || st === "waiting";
}

export function needsYou(item) {
  const st = itemState(item);
  if (st === "blocked") return true;
  if (item?.message?.channel === "decisions" && st !== "completed" && st !== "cancelled") {
    return true;
  }
  return false;
}

/** First non-empty line, normalized for single-line table title. */
export function itemTitle(item) {
  const text = messageText(item?.message).trim();
  if (!text) return "(empty)";
  const firstLine = text.split(/\r?\n/).find((l) => l.trim()) || text;
  return firstLine.replace(/\s+/g, " ").trim();
}

/** Short display ID: last 6 chars of the thread UUID + suffix if present. */
export function shortId(id) {
  if (!id) return "—";
  const m = /([0-9a-f]{4,})_\d+$/i.exec(id);
  if (m) return `#${m[1].slice(-5)}`;
  return `#${String(id).slice(-6)}`;
}

/** Who owns/handles this item right now: claimer > assigned `for` > author name. */
export function actorName(item) {
  const msg = item?.message;
  const task = msg?.task;
  const claimActor = task?.claim?.actor || task?.claim?.by;
  if (claimActor) {
    return profileFromActor(claimActor);
  }
  if (task?.for) {
    return profileFromActor(task.for);
  }
  if (msg?.by?.profile) return msg.by.profile;
  if (msg?.author?.name) return msg.author.name;
  return "—";
}

export function profileFromActor(actor) {
  if (!actor) return "—";
  const plus = actor.indexOf("+");
  if (plus >= 0) return actor.slice(plus + 1);
  const slash = actor.indexOf("/");
  if (slash >= 0) return actor.slice(slash + 1);
  return actor.slice(-8);
}

/** Latest activity timestamp in ms. */
export function itemUpdatedMs(item) {
  const raw = item?.last?.createdAt || item?.message?.editedAt || item?.message?.createdAt;
  const ms = raw ? Date.parse(raw) : 0;
  return Number.isFinite(ms) ? ms : 0;
}

/** Duration in ms from creation to latest update (or now if active). */
export function itemElapsedMs(item, now = Date.now()) {
  const start = item?.message?.createdAt ? Date.parse(item.message.createdAt) : 0;
  if (!start || !Number.isFinite(start)) return 0;
  const st = itemState(item);
  if (st === "completed" || st === "failed" || st === "cancelled") {
    const end = itemUpdatedMs(item) || start;
    return Math.max(0, end - start);
  }
  return Math.max(0, now - start);
}

export function formatAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ${min % 60}m`;
  const day = Math.floor(hr / 24);
  return `${day}d ${hr % 24}h`;
}

export function formatClock(ms = Date.now()) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** User-defined labels (excluding internal `board.*`). */
export function userLabels(item) {
  const labels = item?.message?.labels || {};
  return Object.entries(labels).filter(([k]) => !k.startsWith("board."));
}

/** Flatten all channel payloads into a deduplicated list of threads/tasks. */
export function collectItems(byChannel = []) {
  const map = new Map();
  for (const ch of byChannel) {
    for (const thread of ch.threads || []) {
      const id = thread?.message?.id;
      if (!id || thread.message.deleted) continue;
      map.set(id, thread);
    }
  }
  return [...map.values()];
}

const STATE_PRIORITY = {
  blocked: 0,
  claimed: 1,
  ready: 2,
  waiting: 3,
  failed: 4,
  thread: 5,
  completed: 6,
  cancelled: 7,
};

/** Sort items: blocked/needs-you first, then claimed, ready, waiting, failed, thread, completed; newest first within group. */
export function sortItems(items) {
  return [...items].sort((a, b) => {
    const nyA = needsYou(a) ? 0 : 1;
    const nyB = needsYou(b) ? 0 : 1;
    if (nyA !== nyB) return nyA - nyB;

    const pA = STATE_PRIORITY[itemState(a)] ?? 9;
    const pB = STATE_PRIORITY[itemState(b)] ?? 9;
    if (pA !== pB) return pA - pB;

    return itemUpdatedMs(b) - itemUpdatedMs(a);
  });
}

/** Filter items by selected channel (null = All), view tab, task state filter, and search query. */
export function filterItems(items, { channel = null, view = "tasks", taskFilter = "all", query = "" } = {}) {
  const q = query.trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (channel && item?.message?.channel !== channel) return false;

    const st = itemState(item);
    if (view === "tasks") {
      if (!isTask(item)) return false;
      if (taskFilter === "open" && !isActive(item)) return false;
      if (taskFilter === "blocked" && !needsYou(item)) return false;
      if (taskFilter === "ready" && st !== "ready" && st !== "waiting") return false;
    }

    if (q) {
      const hay = [
        item?.message?.channel || "",
        item?.message?.text || "",
        item?.message?.id || "",
        actorName(item),
        st,
        ...userLabels(item).map(([k, v]) => `${k}=${v}`),
        item?.last?.text || "",
      ].join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }

    return true;
  });

  if (view === "threads") {
    // Channel threads view: newest activity first (like clicking a channel in web inspector)
    return [...filtered].sort((a, b) => itemUpdatedMs(b) - itemUpdatedMs(a));
  }
  return sortItems(filtered);
}

/** Compute counts for view tabs and KPI cards (scoped to channel when selected). */
export function summarize(items, channels = [], selectedChannel = null, now = Date.now()) {
  const scoped = selectedChannel
    ? items.filter((it) => it?.message?.channel === selectedChannel)
    : items;

  const counts = {
    active: 0,
    needsYou: 0,
    ready: 0,
    waiting: 0,
    claimed: 0,
    blocked: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    threads: 0,
    tasks: 0,
    all: scoped.length,
  };

  for (const item of scoped) {
    const st = itemState(item);
    if (isTask(item)) counts.tasks += 1;
    else counts.threads += 1;
    if (isActive(item)) counts.active += 1;
    if (needsYou(item)) counts.needsYou += 1;
    if (st === "ready") counts.ready += 1;
    if (st === "waiting") counts.waiting += 1;
    if (st === "claimed") counts.claimed += 1;
    if (st === "blocked") counts.blocked += 1;
    if (st === "completed") counts.completed += 1;
    if (st === "failed") counts.failed += 1;
    if (st === "cancelled") counts.cancelled += 1;
  }

  // Card 1: Channels breakdown (always across all channels so user sees whole board)
  const channelStats = channels.map((ch) => {
    const chItems = items.filter((it) => it?.message?.channel === ch);
    const active = chItems.filter((it) => isActive(it)).length;
    const blocked = chItems.filter((it) => needsYou(it)).length;
    return { channel: ch, total: chItems.length, active, blocked };
  });

  // Card 2: Task states breakdown
  const stateStats = [
    { key: "blocked", label: "Needs you", count: counts.blocked, tone: "warn" },
    { key: "claimed", label: "Claimed", count: counts.claimed, tone: "brand" },
    { key: "ready", label: "Ready", count: counts.ready + counts.waiting, tone: "info" },
    { key: "completed", label: "Completed", count: counts.completed, tone: "up" },
    { key: "failed", label: "Failed", count: counts.failed, tone: "down" },
  ];

  // Card 3: Agents / recent activity (latest 4 distinct items or active actors)
  const agentMap = new Map();
  for (const item of scoped) {
    const name = actorName(item);
    if (!name || name === "—") continue;
    const cur = agentMap.get(name) || { name, active: 0, total: 0, latestMs: 0, elapsedMs: 0 };
    cur.total += 1;
    if (isActive(item)) cur.active += 1;
    const updated = itemUpdatedMs(item);
    if (updated >= cur.latestMs) {
      cur.latestMs = updated;
      cur.elapsedMs = itemElapsedMs(item, now);
    }
    agentMap.set(name, cur);
  }
  const agentStats = [...agentMap.values()]
    .sort((a, b) => (b.active - a.active) || (b.latestMs - a.latestMs))
    .slice(0, 4);

  return { counts, channelStats, stateStats, agentStats };
}

/**
 * Apply a live `vb tail --json` event into the in-memory item list.
 * Returns { items, channels, touchedId } so TUI can redraw immediately.
 */
export function applyTailEvent(items, channels, event) {
  const msg = event?.message;
  if (!msg || !msg.id) return { items, channels, touchedId: null };

  const nextChannels = channels.includes(msg.channel) || !msg.channel
    ? channels
    : [...channels, msg.channel].sort();

  const rootId = msg.re || msg.id;
  const idx = items.findIndex((it) => it?.message?.id === rootId);

  if (!msg.re) {
    // Root message created/updated/task state changed
    if (msg.deleted) {
      return {
        items: idx >= 0 ? items.filter((_, i) => i !== idx) : items,
        channels: nextChannels,
        touchedId: rootId,
      };
    }
    const existing = idx >= 0 ? items[idx] : null;
    const updated = {
      message: msg,
      replies: existing?.replies ?? 0,
      last: existing?.last ?? null,
    };
    const nextItems = idx >= 0
      ? items.map((it, i) => (i === idx ? updated : it))
      : [updated, ...items];
    return { items: nextItems, channels: nextChannels, touchedId: rootId };
  }

  // Reply landed in an existing thread
  if (idx >= 0) {
    const existing = items[idx];
    const last = existing?.last;
    // `vb tail --last N` replays replies the initial read already counted (and so does a reconnect):
    // only a reply newer than the latest one known is new. An update to that latest one (an edit,
    // a label) refreshes it; a replayed post of it, or anything about an older reply, changes nothing.
    const posted = event.type === "message.posted";
    const isLast = last?.id === msg.id;
    const isNewReply = posted && !isLast && isNewerThan(msg, last);
    const updatesLast = isLast && !posted;
    if (!isNewReply && !updatesLast) return { items, channels: nextChannels, touchedId: rootId };
    const updated = {
      ...existing,
      replies: (existing.replies || 0) + (isNewReply ? 1 : 0),
      last: msg,
    };
    const nextItems = items.map((it, i) => (i === idx ? updated : it));
    return { items: nextItems, channels: nextChannels, touchedId: rootId };
  }

  return { items, channels: nextChannels, touchedId: rootId };
}

/** Whether `msg` was posted after `last` (true when there is no `last`, or a time is missing). */
function isNewerThan(msg, last) {
  if (!last) return true;
  const a = Date.parse(msg?.createdAt ?? "");
  const b = Date.parse(last?.createdAt ?? "");
  if (!Number.isFinite(a) || !Number.isFinite(b)) return true;
  return a > b;
}

// ---------------------------------------------------------------------------
// Activity feed (normalized cross-channel event timeline)

function singleLine(text) {
  const s = String(text ?? "").trim();
  if (!s) return "";
  return (s.split(/\r?\n/).find((l) => l.trim()) || s).replace(/\s+/g, " ").trim();
}

export function normalizeActivity(event) {
  if (!event || !event.type) return null;
  const msg = event.message || {};
  const payload = event.payload || {};
  const type = event.type;
  const channel = msg.channel || payload.channel || "";
  const rootId = msg.re || payload.re || msg.id || payload.id || null;
  const messageId = msg.id || payload.id || null;
  const actor =
    event.actor?.name ||
    payload.by?.profile ||
    msg.by?.profile ||
    msg.author?.name ||
    profileFromActor(payload.by?.actor || event.actor?.id) ||
    "—";
  const createdAt = event.createdAt || msg.createdAt || "";
  const createdMs = createdAt ? Date.parse(createdAt) : Date.now();
  const text = msg.text ? messageText(msg) : payload.text || "";
  const rootText = singleLine(text);

  let label = type;
  let tone = "dim";
  let summary = rootText || "(no text)";
  let detail = text;

  if (type === "message.posted") {
    if (msg.re || payload.re) {
      label = "Reply";
      tone = "brand";
    } else {
      label = "Post";
      tone = "info";
    }
  } else if (type === "task.created") {
    label = "Task+";
    tone = "info";
    if (payload.for) summary = `→${payload.for} · ${rootText}`;
  } else if (type === "task.claimed") {
    label = "Claim";
    tone = "brand";
  } else if (type === "task.completed") {
    label = "Done";
    tone = "up";
    if (payload.result) {
      summary = singleLine(payload.result);
      detail = payload.result;
    }
  } else if (type === "task.blocked") {
    label = "Block";
    tone = "warn";
    if (payload.reason) {
      summary = singleLine(payload.reason);
      detail = payload.reason;
    }
  } else if (type === "task.unblocked") {
    label = "Unblock";
    tone = "up";
  } else if (type === "task.failed") {
    label = "Fail";
    tone = "down";
    if (payload.reason) {
      summary = singleLine(payload.reason);
      detail = payload.reason;
    }
  } else if (type === "task.cancelled") {
    label = "Cancel";
    tone = "dim";
    if (payload.reason) {
      summary = singleLine(payload.reason);
      detail = payload.reason;
    }
  } else if (type === "task.assigned") {
    label = "Assign";
    tone = "brand";
    const target = payload.for ? `→ ${payload.for}` : "→ pool";
    summary = `${target} · ${rootText}`;
  } else if (type === "labels.changed") {
    label = "Label";
    tone = "dim";
    const setPairs = Object.entries(payload.set || {}).map(([k, v]) => `+${k}=${v}`);
    const unsetPairs = (payload.unset || []).map((k) => `-${k}`);
    const diff = [...setPairs, ...unsetPairs].join(" ");
    if (diff) summary = `${diff} · ${rootText}`;
  } else if (type === "reaction.added" || type === "reaction.removed") {
    label = type === "reaction.added" ? "React" : "Unreact";
    tone = "dim";
    summary = `${payload.emoji || ""} ${rootText}`.trim();
  } else if (type === "message.edited") {
    label = "Edit";
    tone = "dim";
  } else if (type === "message.deleted") {
    label = "Delete";
    tone = "down";
  }

  return {
    cursor: event.cursor || `${type}:${messageId || ""}:${createdMs}`,
    type,
    label,
    tone,
    channel,
    rootId,
    messageId,
    actor,
    summary,
    detail,
    rootText,
    createdAt,
    createdMs: Number.isFinite(createdMs) ? createdMs : Date.now(),
  };
}

/** Add an event into the activity list (deduplicated by cursor, newest first). */
export function recordActivity(activities, event, maxItems = 200) {
  const entry = normalizeActivity(event);
  if (!entry) return activities;
  if (activities.some((a) => a.cursor === entry.cursor)) return activities;
  const next = [entry, ...activities];
  next.sort((a, b) => b.createdMs - a.createdMs);
  return next.slice(0, maxItems);
}

/** Filter activity entries by channel and search query. */
export function filterActivities(activities, { channel = null, query = "" } = {}) {
  const q = query.trim().toLowerCase();
  return activities.filter((a) => {
    if (channel && a.channel !== channel) return false;
    if (q) {
      const hay = `${a.channel} ${a.label} ${a.type} ${a.actor} ${a.summary} ${a.rootText}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}
