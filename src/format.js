// Pure terminal renderer for board-tui: state in, lines + hit regions out.
// Zero I/O and zero runtime dependencies so tests run cleanly across all sizes.
import {
  TASK_FILTERS,
  VIEWS,
  actorName,
  formatAge,
  formatClock,
  isTask,
  itemElapsedMs,
  itemState,
  itemTitle,
  needsYou,
  profileFromActor,
  shortId,
  summarize,
  userLabels,
} from "./state.js";
import { blockId, blockIds, blockView, messageSegments, messageText } from "./blocks.js";

const ESC = "\x1b[";

// ---------------------------------------------------------------------------
// Palettes

const fgRgb = (hex) => `38;2;${parseInt(hex.slice(1, 3), 16)};${parseInt(hex.slice(3, 5), 16)};${parseInt(hex.slice(5, 7), 16)}`;
const sgr = (code) => (text) => (text ? `${ESC}${code}m${text}${ESC}0m` : "");

// OSC 8: the text opens `url` on click in terminals that support it, and stays plain text elsewhere.
const OSC8_CLOSE = "\x1b]8;;\x1b\\";
const hyperlink = (url, text) => `\x1b]8;;${String(url).replace(/[\x00-\x1f\x7f]/g, "")}\x1b\\${text}${OSC8_CLOSE}`;

export function palette(dark = true) {
  const accentHex = dark ? "#6AB0FF" : "#1066C6";
  const upHex = dark ? "#5CE08B" : "#15803D";
  const warnHex = dark ? "#F0B04A" : "#B45309";
  const downHex = dark ? "#F26D7D" : "#DC2626";
  const infoHex = dark ? "#56CFE1" : "#0E7490";
  const borderHex = dark ? "#4A5568" : "#94A3B8";
  const mutedHex = dark ? "#8B98A9" : "#64748B";
  const wash = `48;2;${dark ? "27;42;61" : "227;238;251"}`;

  return {
    dark,
    bold: sgr("1"),
    dim: sgr(fgRgb(mutedHex)),
    border: sgr(fgRgb(borderHex)),
    brand: sgr(fgRgb(accentHex)),
    brandBold: sgr(`1;${fgRgb(accentHex)}`),
    up: sgr(fgRgb(upHex)),
    warn: sgr(fgRgb(warnHex)),
    warnBold: sgr(`1;${fgRgb(warnHex)}`),
    down: sgr(fgRgb(downHex)),
    info: sgr(fgRgb(infoHex)),
    link: (text, url) => (text ? hyperlink(url, sgr(`4;${fgRgb(accentHex)}`)(text)) : ""),
    selected: (text) => `${ESC}${wash}m${text.replaceAll(`${ESC}0m`, `${ESC}0;${wash}m`)}${ESC}0m`,
  };
}

export const PLAIN = {
  dark: true,
  bold: (t) => t,
  dim: (t) => t,
  border: (t) => t,
  brand: (t) => t,
  brandBold: (t) => t,
  up: (t) => t,
  warn: (t) => t,
  warnBold: (t) => t,
  down: (t) => t,
  info: (t) => t,
  link: (t) => t,
  selected: (t) => t,
};

// ---------------------------------------------------------------------------
// Cell measurement & CJK-safe string helpers

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\]8;;[^\x1b]*\x1b\\/g;

export const strip = (text) => String(text ?? "").replace(ANSI_RE, "");

function isWide(code) {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

export function cells(text) {
  let width = 0;
  for (const ch of strip(text)) {
    width += isWide(ch.codePointAt(0)) ? 2 : 1;
  }
  return width;
}

export function fit(text, width) {
  if (width <= 0) return "";
  const clean = String(text ?? "");
  if (cells(clean) <= width) return clean;
  if (width === 1) return "…";
  let out = "";
  let used = 0;
  for (const ch of clean) {
    const w = isWide(ch.codePointAt(0)) ? 2 : 1;
    if (used + w > width - 1) break;
    out += ch;
    used += w;
  }
  return out + "…";
}

export function clip(line, width) {
  if (width <= 0) return "";
  const raw = String(line ?? "");
  if (cells(raw) <= width) return raw;
  let out = "";
  let used = 0;
  let linked = false;
  const token = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\]8;;[^\x1b]*\x1b\\|[\s\S]/gu;
  for (const [part] of raw.matchAll(token)) {
    if (part.startsWith("\x1b")) {
      out += part;
      if (part.startsWith("\x1b]8;;")) linked = part !== OSC8_CLOSE;
      continue;
    }
    const w = isWide(part.codePointAt(0)) ? 2 : 1;
    if (used + w > width) break;
    out += part;
    used += w;
  }
  // A link cut off mid-text still ends here, so it doesn't run on into the rest of the screen.
  return `${out}${ESC}0m${linked ? OSC8_CLOSE : ""}`;
}

export function padEnd(text, width) {
  const diff = width - cells(text);
  return diff > 0 ? text + " ".repeat(diff) : clip(text, width);
}

export function padStart(text, width) {
  const diff = width - cells(text);
  return diff > 0 ? " ".repeat(diff) + text : clip(text, width);
}

export function spread(left, right, width) {
  const rightW = cells(right);
  if (rightW >= width) return clip(right, width);
  return padEnd(clip(left, width - rightW - 1), width - rightW) + right;
}

/**
 * What to write to redraw a `width` × `height` screen with `lines`, from its top left corner. A
 * line short of the edge clears the rest of its row, and rows below the last line are cleared from
 * the start of the next row: right after a line that fills its row the cursor still sits on that
 * row's last cell, so clearing from there would erase the bottom right corner.
 */
export function screenFrame(lines, width, height) {
  const body = lines.map((line) => (cells(line) < width ? line + "\x1b[K" : line)).join("\r\n");
  return "\x1b[H" + body + (lines.length < height ? "\r\n\x1b[J" : "");
}

/** Wrap plain text into lines of at most `width` cells (handles CJK without spaces too). */
export function wrap(text, width) {
  if (width <= 0) return [];
  const raw = String(text ?? "");
  if (!raw.trim()) return [""];
  const out = [];
  for (const para of raw.split(/\r?\n/)) {
    if (!para.trim()) {
      out.push("");
      continue;
    }
    let line = "";
    let used = 0;
    // Break into tokens: whitespace, ASCII words, or individual wide chars
    const tokens = para.match(/\s+|[!-~]+|./gu) || [];
    for (const tok of tokens) {
      if (/^\s+$/.test(tok)) {
        if (line && used + 1 <= width) {
          line += " ";
          used += 1;
        }
        continue;
      }
      const tw = cells(tok);
      if (used + tw <= width) {
        line += tok;
        used += tw;
        continue;
      }
      if (line) {
        out.push(line.trimEnd());
        line = "";
        used = 0;
      }
      if (tw <= width) {
        line = tok;
        used = tw;
      } else {
        // Hard-break long token
        for (const ch of tok) {
          const cw = isWide(ch.codePointAt(0)) ? 2 : 1;
          if (used + cw > width && line) {
            out.push(line);
            line = "";
            used = 0;
          }
          line += ch;
          used += cw;
        }
      }
    }
    if (line) out.push(line.trimEnd());
  }
  return out;
}

// ---------------------------------------------------------------------------
// Drawing primitives

function renderBar(ratio, width, colorFn, colors) {
  if (width <= 0) return "";
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const filled = clamped > 0 ? Math.max(1, Math.round(clamped * width)) : 0;
  const empty = Math.max(0, width - filled);
  return colorFn("▰".repeat(filled)) + colors.dim("·".repeat(empty));
}

function drawBox(title, bodyLines, width, height, colors, footer = "") {
  const inner = Math.max(1, width - 2);
  const b = colors.border;
  const topLabel = title ? ` ${fit(title, Math.max(1, inner - 3))} ` : "";
  const topDash = Math.max(0, inner - 1 - cells(topLabel));
  const lines = [b("┌─") + colors.dim(topLabel) + b("─".repeat(topDash) + "┐")];

  const bodySlots = Math.max(0, height - 2 - (footer ? 1 : 0));
  for (let i = 0; i < bodySlots; i++) {
    const content = bodyLines[i] ?? "";
    lines.push(b("│") + " " + padEnd(content, Math.max(0, inner - 2)) + " " + b("│"));
  }
  if (footer && height >= 3) {
    lines.push(b("│") + " " + padEnd(colors.dim(fit(footer, Math.max(0, inner - 2))), Math.max(0, inner - 2)) + " " + b("│"));
  }
  lines.push(b("└" + "─".repeat(inner) + "┘"));
  return lines;
}

function stateBadge(item, colors) {
  const st = itemState(item);
  switch (st) {
    case "blocked":
      return { text: "Needs you", styled: colors.warnBold("Needs you") };
    case "claimed":
      return { text: "Claimed", styled: colors.brand("Claimed") };
    case "ready":
      return { text: "Ready", styled: colors.info("Ready") };
    case "waiting":
      return { text: "Waiting", styled: colors.dim("Waiting") };
    case "completed":
      return { text: "Completed", styled: colors.up("Completed") };
    case "failed":
      return { text: "Failed", styled: colors.down("Failed") };
    case "cancelled":
      return { text: "Cancelled", styled: colors.dim("Cancelled") };
    default:
      return { text: "Thread", styled: colors.dim("Thread") };
  }
}

// ---------------------------------------------------------------------------
// Top KPI cards (3 columns side by side on wide panes)

function renderCards(summary, width, colors) {
  const gap = 2;
  const cardW = Math.floor((width - gap * 2) / 3);
  const lastW = width - cardW * 2 - gap * 2;
  const cardH = 8;

  // Card 1: Channels
  const maxCh = Math.max(1, ...summary.channelStats.map((c) => c.total));
  const chInner = Math.max(8, cardW - 4);
  const chLines = summary.channelStats.slice(0, 5).map((c) => {
    const countStr = `${c.active}/${c.total}`;
    const nameW = Math.min(12, Math.max(6, Math.floor(chInner * 0.36)));
    const barW = Math.max(4, chInner - nameW - cells(countStr) - 2);
    const barColor = c.blocked > 0 ? colors.warn : colors.brand;
    return `${padEnd(fit(c.channel, nameW), nameW)} ${renderBar(c.total / maxCh, barW, barColor, colors)} ${colors.dim(countStr)}`;
  });
  if (chLines.length === 0) chLines.push(colors.dim("No channels yet"));
  const card1 = drawBox("Channels", chLines, cardW, cardH, colors, "All channels · open/total");

  // Card 2: Task states
  const maxSt = Math.max(1, ...summary.stateStats.map((s) => s.count));
  const stInner = Math.max(8, cardW - 4);
  const stLines = summary.stateStats.slice(0, 5).map((s) => {
    const countStr = String(s.count);
    const labelW = 10;
    const barW = Math.max(4, stInner - labelW - countStr.length - 2);
    const toneFn = colors[s.tone] || colors.dim;
    return `${padEnd(fit(s.label, labelW), labelW)} ${renderBar(s.count / maxSt, barW, toneFn, colors)} ${countStr}`;
  });
  const card2 = drawBox("Task states", stLines, cardW, cardH, colors, `${summary.counts.tasks} tasks · ${summary.counts.threads} threads`);

  // Card 3: Agents
  const maxAg = Math.max(1, ...summary.agentStats.map((a) => a.total));
  const agInner = Math.max(8, lastW - 4);
  const agLines = summary.agentStats.slice(0, 5).map((a) => {
    const rightStr = formatAge(a.elapsedMs);
    const nameW = Math.min(12, Math.max(6, Math.floor(agInner * 0.36)));
    const barW = Math.max(4, agInner - nameW - cells(rightStr) - 2);
    const barColor = a.active > 0 ? colors.brand : colors.up;
    return `${padEnd(fit(a.name, nameW), nameW)} ${renderBar(a.total / maxAg, barW, barColor, colors)} ${colors.dim(rightStr)}`;
  });
  if (agLines.length === 0) agLines.push(colors.dim("No agent activity yet"));
  const card3 = drawBox("Agents", agLines, lastW, cardH, colors, "Latest · active & elapsed");

  const merged = [];
  for (let i = 0; i < cardH; i++) {
    merged.push(card1[i] + " ".repeat(gap) + card2[i] + " ".repeat(gap) + card3[i]);
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Selected detail preview card (right column on wide panes)

function renderSelectedCard(item, width, height, colors, now) {
  const inner = Math.max(6, width - 4);
  if (!item) {
    return drawBox("Selected", [colors.dim("No item selected."), "", colors.dim("Press n to create a task.")], width, height, colors);
  }

  const msg = item.message;
  const task = msg.task;
  const badge = stateBadge(item, colors);
  const lines = [];

  // Title (wrapped up to 3 lines)
  const titleLines = wrap(itemTitle(item), inner).slice(0, 3);
  for (const tl of titleLines) lines.push(colors.bold(tl));

  // Channel + ID + age
  lines.push(colors.dim(`${msg.channel} · ${shortId(msg.id)} · ${formatAge(itemElapsedMs(item, now))}`));

  // State + For / Claimed
  const who = task?.claim?.actor || task?.claim?.by
    ? `claimed by ${actorName(item)}`
    : task?.for
      ? `for ${profileFromActor(task.for)}`
      : `by ${actorName(item)}`;
  lines.push(`${badge.styled} ${colors.dim("· " + who)}`);

  // Block reason or completion result
  if (task?.blocked?.reason) {
    lines.push("");
    lines.push(colors.warnBold("Blocked:"));
    for (const bl of wrap(task.blocked.reason, inner).slice(0, 3)) {
      lines.push(colors.warn(bl));
    }
  } else if (task?.result) {
    lines.push("");
    lines.push(colors.up("Result:"));
    for (const rl of wrap(task.result, inner).slice(0, 3)) {
      lines.push(rl);
    }
  } else if (task?.reason) {
    lines.push("");
    lines.push(colors.down("Reason:"));
    for (const rl of wrap(task.reason, inner).slice(0, 2)) {
      lines.push(rl);
    }
  }

  // Labels
  const labels = userLabels(item);
  if (labels.length > 0) {
    lines.push("");
    const labelStr = labels.map(([k, v]) => `${k}=${v}`).join("  ");
    lines.push(colors.dim(fit(`Labels: ${labelStr}`, inner)));
  }

  // Latest reply preview
  if (item.last && item.last.text) {
    lines.push("");
    const lastBy = item.last.by?.profile || item.last.author?.name || "reply";
    lines.push(colors.dim(`Latest (${item.replies || 1} · ${lastBy}):`));
    for (const rl of wrap(messageText(item.last), inner).slice(0, 3)) {
      lines.push(colors.dim(rl));
    }
  } else {
    // Show extra body lines if the root text has more than the title
    const rest = messageText(msg).trim();
    if (rest.length > itemTitle(item).length + 2) {
      lines.push("");
      for (const bl of wrap(rest, inner).slice(1, 4)) {
        lines.push(colors.dim(bl));
      }
    }
  }

  // Action hint at bottom
  const actions = needsYou(item)
    ? "↵ Open · u Unblock · a Reply"
    : "↵ Open · a Reply · f For · c Done";

  return drawBox(isTask(item) ? "Selected task" : "Selected thread", lines, width, height, colors, actions);
}

function renderSelectedActivityCard(entry, width, height, colors) {
  const inner = Math.max(6, width - 4);
  if (!entry) {
    return drawBox("Selected event", [colors.dim("Waiting for activity events…")], width, height, colors);
  }
  const toneFn = colors[entry.tone] || colors.dim;
  const lines = [];
  lines.push(`${toneFn(entry.label)} ${colors.dim("· " + entry.type)}`);
  lines.push(colors.dim(`${entry.channel || "board"} · ${shortId(entry.rootId)} · ${formatClock(entry.createdMs)}`));
  lines.push(`${colors.bold(entry.actor)}`);
  lines.push("");

  const detailText = entry.detail || entry.summary || "";
  for (const l of wrap(detailText, inner).slice(0, 6)) {
    lines.push(l);
  }

  if (entry.rootText && entry.rootText !== entry.summary) {
    lines.push("");
    lines.push(colors.dim("Thread:"));
    for (const l of wrap(entry.rootText, inner).slice(0, 3)) {
      lines.push(colors.dim(l));
    }
  }

  return drawBox("Selected event", lines, width, height, colors, "↵ Open thread · a Reply");
}

// ---------------------------------------------------------------------------
// Main Dashboard screen

export function renderDashboard(state, width, height, colors = palette(true)) {
  const W = Math.max(40, width);
  const H = Math.max(12, height);
  const now = state.now || Date.now();
  const regions = [];
  const lines = [];

  const summary = summarize(state.items || [], state.channels || [], state.channel, now);

  // Row 0: Header
  const liveTag = state.loading
    ? colors.warn("◐ syncing…")
    : state.live
      ? colors.up("● live")
      : colors.dim("○ idle");
  const headerLeft = `${colors.brandBold("VERCEL BOARD")}  ${colors.dim("As of " + formatClock(state.fetchedAt || now))}  ${liveTag}`;
  const handle = state.whoami?.handle ? `@${state.whoami.handle}` : "";
  const headerRight = colors.dim(`${W}×${H}${handle ? " · " + handle : ""}`);
  lines.push(spread(headerLeft, headerRight, W));

  // Row 1: Channel tabs
  const chTabs = [{ id: null, label: "All channels" }, ...(state.channels || []).map((c) => ({ id: c, label: c }))];
  let chLine = "";
  let xCursor = 0;
  for (const tab of chTabs) {
    const active = state.channel === tab.id;
    const raw = active ? `[${tab.label}]` : tab.label;
    const styled = active ? colors.brandBold(raw) : colors.dim(raw);
    const tw = cells(raw);
    if (xCursor + tw > W) break;
    regions.push({ kind: "channel", value: tab.id, y: lines.length, x1: xCursor, x2: xCursor + tw - 1 });
    chLine += (xCursor > 0 ? "  " : "") + styled;
    xCursor += (xCursor > 0 ? 2 : 0) + tw;
  }
  lines.push(clip(chLine, W));

  // Row 2: Compact summary counter line
  const c = summary.counts;
  const needsPart = c.needsYou > 0 ? colors.warnBold(`${c.needsYou} need you`) : colors.dim("0 need you");
  const statusLine = `${colors.brand(`${c.active} active`)} · ${needsPart} · ${colors.info(`${c.ready + c.waiting} ready`)} · ${colors.dim(`${c.completed} completed`)}`;
  const searchPart = state.query ? colors.warn(`  filter: /${state.query}`) : "";
  lines.push(clip(statusLine + searchPart, W));

  // Optional 3 KPI cards on wide + tall terminals
  const showCards = W >= 96 && H >= 24;
  if (showCards) {
    lines.push(...renderCards(summary, W, colors));
  }

  // Blank separator
  lines.push("");

  // View tabs bar (1 Activity · 2 Tasks · 3 Threads + Tasks state filter + Theme toggle)
  const activityCount = (state.channel
    ? (state.activities || []).filter((a) => a.channel === state.channel)
    : (state.activities || [])).length;
  const viewCounts = {
    activity: activityCount,
    tasks: c.tasks,
    threads: c.all,
  };
  let tabLine = "";
  let tx = 0;
  for (const v of VIEWS) {
    const active = state.view === v.id;
    const label = `${v.label} ${viewCounts[v.id] ?? 0}`;
    const raw = active ? `[${label}]` : label;
    const styled = active
      ? colors.brandBold(raw)
      : v.id === "tasks" && c.needsYou > 0
        ? colors.warn(raw)
        : colors.dim(raw);
    const tw = cells(raw);
    if (tx + tw > W - 12) break;
    regions.push({ kind: "view", value: v.id, y: lines.length, x1: tx, x2: tx + tw - 1 });
    tabLine += (tx > 0 ? "  " : "") + styled;
    tx += (tx > 0 ? 2 : 0) + tw;
  }
  if (state.view === "tasks") {
    const tf = TASK_FILTERS.find((f) => f.id === (state.taskFilter || "all")) || TASK_FILTERS[0];
    const filterRaw = `State: ${tf.label}`;
    const fw = cells(filterRaw);
    if (tx + 3 + fw <= W - 12) {
      const fx = tx + 3;
      regions.push({ kind: "task-filter", value: "cycle", y: lines.length, x1: fx, x2: fx + fw - 1 });
      const styledFilter = tf.id === "blocked" ? colors.warnBold(filterRaw) : tf.id !== "all" ? colors.info(filterRaw) : colors.dim(filterRaw);
      tabLine += "   " + styledFilter;
      tx = fx + fw;
    }
  }
  const themeRaw = colors.dark ? "Light mode" : "Dark mode";
  const themeW = cells(themeRaw);
  const themeX = Math.max(tx + 2, W - themeW);
  if (themeX + themeW <= W) {
    regions.push({ kind: "theme", value: "toggle", y: lines.length, x1: themeX, x2: themeX + themeW - 1 });
    tabLine = spread(tabLine, colors.dim(themeRaw), W);
  }
  lines.push(clip(tabLine, W));

  // Main body height (reserve 1 line for footer, plus 1 line for notice/error if present)
  const hasBanner = Boolean(state.error || state.notice);
  const footerLines = hasBanner ? 2 : 1;
  const bodyH = Math.max(4, H - lines.length - footerLines);

  const isActivityView = state.view === "activity";
  const list = isActivityView ? (state.visibleActivities || []) : (state.visible || []);
  const selectedIdx = Math.max(0, Math.min(state.selected || 0, Math.max(0, list.length - 1)));
  const selectedEntry = list[selectedIdx] || null;

  const twoCol = W >= 100;
  const rightW = twoCol ? Math.min(44, Math.max(32, Math.floor(W * 0.32))) : 0;
  const leftW = twoCol ? W - rightW - 2 : W;

  const rowSlots = Math.max(1, bodyH - 1);
  let scroll = state.scroll || 0;
  if (selectedIdx < scroll) scroll = selectedIdx;
  if (selectedIdx >= scroll + rowSlots) scroll = selectedIdx - rowSlots + 1;
  scroll = Math.max(0, Math.min(scroll, Math.max(0, list.length - rowSlots)));

  const tableStartY = lines.length + 1;
  const leftRows = [];

  if (isActivityView) {
    const timeColW = 8;
    const chColW = leftW >= 68 ? 11 : 0;
    const evColW = 7;
    const actorColW = leftW >= 74 ? 11 : 0;
    const prefixW = 2;
    const gaps = 1 + (chColW ? 1 : 0) + 1 + (actorColW ? 1 : 0) + 1;
    const sumColW = Math.max(12, leftW - prefixW - timeColW - chColW - evColW - actorColW - gaps);

    const hdrParts = [
      "  ",
      padEnd("Time", timeColW),
      " ",
      ...(chColW ? [padEnd("Channel", chColW), " "] : []),
      padEnd("Event", evColW),
      " ",
      ...(actorColW ? [padEnd("Actor", actorColW), " "] : []),
      padEnd("Activity", sumColW),
    ];
    leftRows.push(colors.dim(clip(hdrParts.join(""), leftW)));

    if (list.length === 0) {
      const emptyMsg = state.query
        ? `No activity matches "/${state.query}". Press Esc to clear filter.`
        : "Waiting for live events from vb tail…";
      leftRows.push(colors.dim("  " + fit(emptyMsg, Math.max(10, leftW - 2))));
    } else {
      for (let i = 0; i < rowSlots; i++) {
        const idx = scroll + i;
        if (idx >= list.length) {
          leftRows.push("");
          continue;
        }
        const ev = list[idx];
        const isSel = idx === selectedIdx;
        const toneFn = colors[ev.tone] || colors.dim;
        const rawSummary = fit(ev.summary || "", sumColW);
        const rowParts = [
          isSel ? colors.brandBold("> ") : "  ",
          colors.dim(padEnd(formatClock(ev.createdMs), timeColW)),
          " ",
          ...(chColW ? [colors.dim(padEnd(fit(ev.channel || "", chColW), chColW)), " "] : []),
          padEnd(toneFn(fit(ev.label, evColW)), evColW),
          " ",
          ...(actorColW ? [colors.dim(padEnd(fit(ev.actor || "", actorColW), actorColW)), " "] : []),
          isSel ? colors.bold(padEnd(rawSummary, sumColW)) : padEnd(rawSummary, sumColW),
        ];
        const rendered = padEnd(clip(rowParts.join(""), leftW), leftW);
        leftRows.push(isSel ? colors.selected(rendered) : rendered);
        regions.push({ kind: "row", value: idx, y: tableStartY + i, x1: 0, x2: leftW - 1 });
      }
    }
  } else {
    // Table header
    const chColW = leftW >= 68 ? 11 : 0;
    const stateColW = leftW >= 54 ? 10 : 9;
    const agentColW = leftW >= 74 ? 11 : 0;
    const ageColW = leftW >= 60 ? 8 : 0;
    const prefixW = 2; // "> " or "  "
    const gaps = (chColW ? 1 : 0) + (agentColW ? 1 : 0) + (ageColW ? 1 : 0) + 1;
    const titleColW = Math.max(12, leftW - prefixW - chColW - stateColW - agentColW - ageColW - gaps);

    const hdrParts = [
      "  ",
      ...(chColW ? [padEnd("Channel", chColW), " "] : []),
      padEnd("Task / Thread", titleColW),
      " ",
      padEnd("State", stateColW),
      ...(agentColW ? [" ", padEnd("Agent/For", agentColW)] : []),
      ...(ageColW ? [" ", padStart("Elapsed", ageColW)] : []),
    ];
    leftRows.push(colors.dim(clip(hdrParts.join(""), leftW)));

    if (list.length === 0) {
      const emptyMsg = state.loading
        ? "Loading board channels and tasks…"
        : state.query
          ? `No items match "/${state.query}". Press Esc to clear filter.`
          : "No items in this view. Press n to create a task, or Tab to switch channels.";
      leftRows.push(colors.dim("  " + fit(emptyMsg, Math.max(10, leftW - 2))));
    } else {
      for (let i = 0; i < rowSlots; i++) {
        const idx = scroll + i;
        if (idx >= list.length) {
          leftRows.push("");
          continue;
        }
        const item = list[idx];
        const isSel = idx === selectedIdx;
        const badge = stateBadge(item, colors);
        const replySuffix = item.replies > 0 ? ` (${item.replies})` : "";
        const rawTitle = fit(itemTitle(item) + replySuffix, titleColW);
        const who = item.message?.task?.for
          ? `→${profileFromActor(item.message.task.for)}`
          : actorName(item);
        const elapsed = formatAge(itemElapsedMs(item, now));

        const rowParts = [
          isSel ? colors.brandBold("> ") : "  ",
          ...(chColW ? [colors.dim(padEnd(fit(item.message.channel || "", chColW), chColW)), " "] : []),
          isSel ? colors.bold(padEnd(rawTitle, titleColW)) : padEnd(rawTitle, titleColW),
          " ",
          padEnd(badge.styled, stateColW),
          ...(agentColW ? [" ", colors.dim(padEnd(fit(who, agentColW), agentColW))] : []),
          ...(ageColW ? [" ", colors.dim(padStart(fit(elapsed, ageColW), ageColW))] : []),
        ];
        const rendered = padEnd(clip(rowParts.join(""), leftW), leftW);
        leftRows.push(isSel ? colors.selected(rendered) : rendered);
        regions.push({ kind: "row", value: idx, y: tableStartY + i, x1: 0, x2: leftW - 1 });
      }
    }
  }
  while (leftRows.length < bodyH) leftRows.push("");

  if (twoCol) {
    const rightRows = isActivityView
      ? renderSelectedActivityCard(selectedEntry, rightW, bodyH, colors)
      : renderSelectedCard(selectedEntry, rightW, bodyH, colors, now);
    for (let i = 0; i < bodyH; i++) {
      lines.push(padEnd(leftRows[i] || "", leftW) + "  " + (rightRows[i] || ""));
    }
  } else {
    lines.push(...leftRows.slice(0, bodyH));
  }

  // Optional notice / error banner
  if (hasBanner) {
    const banner = state.error
      ? colors.down(`! ${fit(state.error, W - 2)}`)
      : colors.up(`✓ ${fit(state.notice, W - 2)}`);
    lines.push(clip(banner, W));
  }

  // Footer keybar (leave 1 cell margin on final row so VT100 never scrolls/clips bottom-right digit)
  const rangeStr = list.length > 0
    ? `${scroll + 1}-${Math.min(list.length, scroll + rowSlots)}/${list.length}`
    : "0/0";
  const hints = W >= 142
    ? "↑↓ Select · ↵ Thread · Tab Channel · 1-3 View · s State · n New · a Reply · u Unblock · f For · c Done · / Filter · t Theme · q Quit"
    : W >= 104
      ? "↑↓ Select · ↵ Open · Tab Ch · 1-3 View · s State · n New · a Reply · u Unblock · f For · c Done · / Find · t Theme · q Quit"
      : "↑↓ Sel · ↵ Open · Tab Ch · 1-3 View · s State · n New · a Reply · q Quit";
  lines.push(spread(colors.dim(hints), colors.dim(rangeStr), Math.max(20, W - 1)));

  return { lines: lines.slice(0, H), regions, scroll };
}

// ---------------------------------------------------------------------------
// Full Thread Screen (for Enter inside pane or Rex floating layer)

const URL_VALUE = /^https?:\/\/\S+$/;

/** `text` cut into pieces of at most `width` cells, keeping its spaces (for JSON's indentation). */
function chop(text, width) {
  const out = [];
  let line = "";
  let used = 0;
  for (const ch of String(text)) {
    const w = isWide(ch.codePointAt(0)) ? 2 : 1;
    if (used + w > width && line) {
      out.push(line);
      line = "";
      used = 0;
    }
    line += ch;
    used += w;
  }
  out.push(line);
  return out;
}

/**
 * A data block as a card, as the Board's inspector shows it: its schema (with the schema's
 * description, or "unknown schema" when `schemas` is loaded but hasn't got it), then its fields as
 * aligned `key  value` rows in the schema's order, or with `raw` its data as JSON. URLs are links.
 */
function blockLines(block, width, colors, { schemas = null, raw = false } = {}) {
  const schema = schemas?.get(blockId(block)) ?? null;
  const view = blockView(block, schema);
  const bar = colors.border("│ ");
  const inner = Math.max(12, width - 2);
  const note = schemas && !schema ? "unknown schema" : view.description || "";
  const titleW = cells(view.title);
  const head = colors.brandBold(view.title) + (note && inner - titleW > 6 ? "  " + colors.dim(fit(note, inner - titleW - 2)) : "");
  const out = [bar + head];
  if (raw) {
    const json = JSON.stringify(block?.data ?? null, null, 2) ?? "null";
    for (const line of json.split("\n")) {
      for (const piece of chop(line, inner)) out.push(bar + piece);
    }
    return out.map((l) => "  " + l);
  }
  if (!view.rows.length) out.push(bar + colors.dim("no fields"));
  const widest = Math.max(0, ...view.rows.map((r) => r.depth * 2 + cells(r.key)));
  const keyW = Math.max(1, Math.min(widest, 18, Math.floor(inner / 3)));
  const valueW = Math.max(8, inner - keyW - 2);
  for (const row of view.rows) {
    const key = " ".repeat(row.depth * 2) + row.key;
    if (row.value === "") {
      out.push(bar + colors.dim(clip(key, inner)));
      continue;
    }
    const url = URL_VALUE.test(row.value) ? row.value : null;
    const valueLines = wrap(row.value, valueW).map((l) => (url ? colors.link(l, url) : l));
    out.push(bar + colors.dim(padEnd(key, keyW)) + "  " + valueLines[0]);
    for (const vl of valueLines.slice(1)) out.push(bar + " ".repeat(keyW + 2) + vl);
  }
  if (view.more) out.push(bar + colors.dim(`… ${view.more} more`));
  return out.map((l) => "  " + l);
}

/** A message's body: its prose wrapped and indented, each data block drawn as a card. */
function messageLines(message, width, colors, options = {}) {
  const out = [];
  for (const seg of messageSegments(message)) {
    if (seg.kind === "block") {
      out.push(...blockLines(seg.block, width, colors, options));
      continue;
    }
    // Drop the newline that joins prose to a fence, keep any blank line beyond it.
    const text = seg.text.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
    if (!text.trim()) continue;
    for (const l of wrap(text, width)) out.push("  " + l);
  }
  return out.length ? out : ["  "];
}

export function renderThreadScreen(threadData, ui, width, height, colors = palette(true)) {
  const W = Math.max(40, width);
  const H = Math.max(10, height);
  const lines = [];

  if (!threadData?.message) {
    lines.push(colors.brandBold("THREAD"));
    lines.push("");
    lines.push(colors.dim(ui.loading ? "Loading thread…" : ui.error || "Thread not found."));
    while (lines.length < H - 1) lines.push("");
    lines.push(colors.dim("Esc Back · r Refresh · q Quit"));
    return { lines: lines.slice(0, H), maxScroll: 0 };
  }

  const msg = threadData.message;
  const replies = threadData.replies || [];
  const item = { message: msg, replies: replies.length, last: replies.at(-1) || null };
  const badge = stateBadge(item, colors);
  const blockOptions = { schemas: ui.schemas || null, raw: Boolean(ui.raw) };
  const task = msg.task;

  // Header
  const headerLeft = `${colors.brandBold(msg.channel || "thread")}  ${colors.dim(shortId(msg.id))}  ${badge.styled}`;
  const headerRight = colors.dim(`${replies.length} replies`);
  lines.push(spread(headerLeft, headerRight, W));

  const metaParts = [
    `by ${actorName(item)}`,
    ...(task?.for ? [`for ${profileFromActor(task.for)}`] : []),
    ...userLabels(item).map(([k, v]) => `${k}=${v}`),
  ];
  lines.push(colors.dim(fit(metaParts.join(" · "), W)));
  lines.push(colors.border("─".repeat(W)));

  // Build scrollable content lines
  const content = [];
  const contentW = Math.max(20, W - 2);

  // Root message
  content.push(`${colors.bold(msg.author?.name || actorName(item))} ${colors.dim("· " + formatClock(Date.parse(msg.createdAt || "") || Date.now()))}`);
  content.push(...messageLines(msg, contentW, colors, blockOptions));

  if (task?.blocked?.reason) {
    content.push("");
    content.push("  " + colors.warnBold(`Blocked (${task.blocked.kind || "needs_input"}): ${task.blocked.reason}`));
  }
  if (task?.result) {
    content.push("");
    content.push("  " + colors.up(`Completed result: ${task.result}`));
  }
  if (task?.reason) {
    content.push("");
    content.push("  " + colors.down(`Reason: ${task.reason}`));
  }

  // Replies
  for (const rep of replies) {
    content.push("");
    const who = rep.by?.profile || rep.author?.name || "user";
    const ts = rep.createdAt ? formatClock(Date.parse(rep.createdAt)) : "";
    content.push(`${colors.brand(who)} ${colors.dim("· " + ts)}`);
    content.push(...messageLines(rep, contentW, colors, blockOptions));
    if (rep.attachments?.length) {
      content.push("  " + colors.dim(`[${rep.attachments.length} attachment(s)]`));
    }
  }

  const hasBanner = Boolean(ui.error || ui.notice);
  const bodyH = Math.max(3, H - lines.length - (hasBanner ? 2 : 1));
  const maxScroll = Math.max(0, content.length - bodyH);
  const scroll = Math.max(0, Math.min(ui.scroll || 0, maxScroll));

  for (let i = 0; i < bodyH; i++) {
    lines.push(clip(content[scroll + i] ?? "", W));
  }

  if (hasBanner) {
    const banner = ui.error ? colors.down(`! ${fit(ui.error, W - 2)}`) : colors.up(`✓ ${fit(ui.notice, W - 2)}`);
    lines.push(clip(banner, W));
  }

  const rawHint = blockIds([msg, ...replies]).length ? (ui.raw ? " · v Fields" : " · v JSON") : "";
  const hints = needsYou(item)
    ? `Esc Back · ↑↓ Scroll · u Approve & Unblock · a Reply · f For · c Complete · r Refresh${rawHint}`
    : `Esc Back · ↑↓ Scroll · a Reply · f For · c Complete · r Refresh${rawHint}`;
  const pct = maxScroll > 0 ? `${Math.round((scroll / maxScroll) * 100)}%` : "end";
  lines.push(spread(colors.dim(hints), colors.dim(pct), W));

  return { lines: lines.slice(0, H), maxScroll };
}

// ---------------------------------------------------------------------------
// Interactive Composer / Modal Overlay (drawn centered on top of current screen)

export function renderModalOverlay(baseLines, modal, width, height, colors = palette(true)) {
  const W = Math.max(40, width);
  const H = Math.max(12, height);
  const boxW = Math.min(W - 4, Math.max(44, Math.floor(W * 0.72)));
  const inner = boxW - 4;

  const body = [];
  if (modal.subtitle) {
    body.push(colors.dim(fit(modal.subtitle, inner)));
    body.push("");
  }

  for (let i = 0; i < modal.fields.length; i++) {
    const f = modal.fields[i];
    const focused = i === modal.focus;
    const labelStr = focused ? colors.brandBold(`${f.label}:`) : colors.dim(`${f.label}:`);
    body.push(labelStr);
    const val = f.value || "";
    const shown = val ? val : (focused ? "" : f.placeholder || "");
    const cursor = focused ? colors.brandBold("▏") : "";
    const textPart = val ? shown : colors.dim(shown);
    const fieldLine = focused
      ? colors.selected(padEnd(clip(` ${textPart}${cursor}`, inner), inner))
      : padEnd(clip(` ${textPart}`, inner), inner);
    body.push(fieldLine);
    if (i < modal.fields.length - 1) body.push("");
  }

  if (modal.error) {
    body.push("");
    body.push(colors.down(fit(`! ${modal.error}`, inner)));
  }

  const boxH = Math.min(H - 2, body.length + 4);
  const footer = modal.fields.length > 1
    ? "Tab Next field · Enter Submit · Esc Cancel"
    : "Enter Submit · Esc Cancel";
  const box = drawBox(modal.title, body, boxW, boxH, colors, footer);

  const out = [...baseLines];
  while (out.length < H) out.push("");
  const top = Math.max(1, Math.floor((H - box.length) / 2));
  const left = Math.max(0, Math.floor((W - boxW) / 2));

  for (let i = 0; i < box.length && top + i < H; i++) {
    out[top + i] = " ".repeat(left) + box[i];
  }
  return out.slice(0, H);
}

// ---------------------------------------------------------------------------
// First-run / Setup guidance screen

/**
 * Whether the setup screen should offer `vercel login`: when the CLI's own guidance names it, or, with
 * no guidance at all (older CLIs, plain-text errors), when nothing points elsewhere.
 */
export function offersVercelLogin(setup) {
  if (setup?.vercelLogin) return true;
  return !setup?.hint && !(setup?.next || []).length;
}

/** The CLI's hint and next steps for a setup screen, wrapped to `width`. */
function cliGuidance(setup, width, colors) {
  const out = [];
  if (setup?.hint) out.push(...wrap(setup.hint, width).map((line) => colors.dim(line)));
  for (const step of setup?.next || []) out.push(...wrap(`→ ${step}`, width).map((line) => colors.brand(line)));
  return out;
}

export function renderSetupScreen(setup, width, height, colors = palette(true)) {
  const W = Math.max(40, width);
  const H = Math.max(14, height);
  const boxW = Math.min(W - 4, Math.max(48, Math.min(78, W - 4)));
  const inner = boxW - 4;

  let title = "Board Setup Required";
  let steps = [];
  let footer = "r Retry · q Quit";

  if (setup.kind === "missing_cli") {
    title = "Install Vercel CLI / Board";
    const packages = setup.packages?.length ? setup.packages : ["vercel", "@vercel/board"];
    const command = `npm install -g ${packages.join(" ")}`;
    const failed = setup.install?.status === "failed";
    steps = [
      colors.bold("board-tui needs `vb` (@vercel/board) or `vercel` CLI on PATH."),
      "",
    ];
    if (failed) {
      steps.push(
        colors.down(`Install failed (${setup.install.reason}).`),
        ...wrap(setup.install.hint || "", inner).map((line) => colors.dim(line)),
        "",
        colors.dim("Run it yourself, then press r:"),
        `   ${colors.brand(command)}`,
        "",
        colors.dim("Or press i to try again."),
      );
    } else {
      steps.push(
        colors.dim("Press i to install it now, which runs:"),
        `   ${colors.brand(command)}`,
        "",
        colors.dim("Or run it yourself and press r to retry."),
        colors.dim("Then log in with `vercel login` (board-tui will offer it next)."),
      );
    }
    footer = "i Install · r Retry · q Quit";
  } else if (setup.kind === "not_logged_in" && !offersVercelLogin(setup)) {
    // A board that doesn't take a Vercel login (a self-hosted one): say what the CLI says.
    title = "Board didn't accept your credentials";
    steps = [colors.bold(setup.message || "The board didn't accept your credentials."), "", ...cliGuidance(setup, inner, colors)];
  } else if (setup.kind === "not_logged_in") {
    title = "Log in to Vercel";
    steps = [
      colors.bold("You're not logged in to Vercel yet."),
      "",
      colors.dim("Run login in your browser:"),
      `   ${colors.brand("vercel login")}`,
      "",
      colors.dim("Or press `l` right now to start `vercel login` here."),
      colors.dim("Once signed in, board-tui connects to your team's Board automatically."),
    ];
    footer = "l Run vercel login · r Retry · q Quit";
  } else if (setup.kind === "no_board") {
    title = "Select a Vercel Board";
    steps = [
      colors.bold("Logged in, but no default board was found for this directory."),
      "",
      colors.dim("Pick one of these:"),
      `   ${colors.brand("board-tui --scope <team-slug>")}`,
      `   ${colors.brand("board-tui --url <BOARD_URL>")}`,
      "",
      colors.dim("Or link a project (`vercel link`) / run `board-tui doctor`."),
    ];
  } else {
    title = "Could not connect to Board";
    const guidance = cliGuidance(setup, inner, colors);
    steps = [
      colors.down(fit(setup.message || "Unknown error", inner)),
      "",
      ...(guidance.length ? [...guidance, ""] : []),
      colors.dim("Run `board-tui doctor` to inspect CLI, login, and board status."),
    ];
  }

  const wrapped = [];
  for (const s of steps) {
    if (!s) { wrapped.push(""); continue; }
    wrapped.push(clip(s, inner));
  }

  const boxH = Math.min(H - 4, wrapped.length + 4);
  const box = drawBox(title, wrapped, boxW, boxH, colors, footer);

  const lines = [spread(colors.brandBold("VERCEL BOARD"), colors.dim("setup"), W)];
  const topPad = Math.max(1, Math.floor((H - box.length - 2) / 2));
  for (let i = 0; i < topPad; i++) lines.push("");
  const leftPad = " ".repeat(Math.max(0, Math.floor((W - boxW) / 2)));
  for (const row of box) lines.push(leftPad + row);
  while (lines.length < H - 1) lines.push("");
  lines.push(spread(colors.dim(footer), colors.dim("board-tui"), Math.max(20, W - 1)));
  return lines.slice(0, H);
}
