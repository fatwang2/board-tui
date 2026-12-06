// Pure tui-based view layer for board-tui (0 I/O, testable with createTestApp).
// Uses vercel-labs/tui native components: Table, Tabs, Input, Textarea,
// ScrollArea, Dialog, Listbox, createMarkdown, drawLines, drawBox, drawMeter.
import {
  Dialog,
  Input,
  Listbox,
  ScrollArea,
  Table,
  Tabs,
  Textarea,
  center,
  createMarkdown,
  defaultTheme,
  drawBox,
  drawLines,
  drawMeter,
  inset,
  matchesShortcut,
  mergeStyles,
  split,
  text,
  truncate,
  widthOf,
  wrap,
} from "tui";
import { blockId, blockIds, blockView, messageSegments, messageText } from "./blocks.js";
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

export const ALL_CHANNELS = "__all__";
const URL_VALUE = /^https?:\/\/\S+$/;

// ---------------------------------------------------------------------------
// Themes (auto follows terminal palette via defaultTheme; dark/light are explicit)

export const THEME_MODES = ["auto", "dark", "light"];

const DARK_THEME = {
  ...defaultTheme,
  primary: { fg: "#6AB0FF", bold: true },
  success: { fg: "#5CE08B", bold: true },
  destructive: { fg: "#F26D7D", bold: true },
  muted: { fg: "#8B98A9" },
  highlight: { bg: "#1B2A3D", bold: true },
  selected: { fg: "#6AB0FF", bold: true },
  code: { fg: "#F0B04A" },
  link: { fg: "#6AB0FF", underline: true },
  heading: { bold: true },
  border: { fg: "#4A5568" },
  match: { fg: "#0A0A0A", bg: "#F0B04A" },
};

const LIGHT_THEME = {
  ...defaultTheme,
  primary: { fg: "#1066C6", bold: true },
  success: { fg: "#15803D", bold: true },
  destructive: { fg: "#DC2626", bold: true },
  muted: { fg: "#64748B" },
  highlight: { bg: "#E3EEFB", bold: true },
  selected: { fg: "#1066C6", bold: true },
  code: { fg: "#B45309" },
  link: { fg: "#1066C6", underline: true },
  heading: { bold: true },
  border: { fg: "#94A3B8" },
  match: { fg: "#FFFFFF", bg: "#B45309" },
};

const AUTO_THEME = {
  ...defaultTheme,
};

export function resolveTheme(mode = "auto") {
  if (mode === "dark") return DARK_THEME;
  if (mode === "light") return LIGHT_THEME;
  return AUTO_THEME;
}

export function nextThemeMode(mode = "auto") {
  const idx = THEME_MODES.indexOf(mode);
  return THEME_MODES[(idx + 1) % THEME_MODES.length];
}

function accentStyles(mode) {
  if (mode === "dark") {
    return {
      warn: { fg: "#F0B04A", bold: true },
      info: { fg: "#56CFE1" },
    };
  }
  if (mode === "light") {
    return {
      warn: { fg: "#B45309", bold: true },
      info: { fg: "#0E7490" },
    };
  }
  return {
    warn: { fg: 3, bold: true },
    info: { fg: 6 },
  };
}

// Cache createMarkdown per (frame.styles, frame.theme) so markdown layout cache persists across frames.
const markdownCache = new WeakMap();
function getMarkdown(frame) {
  let byTheme = markdownCache.get(frame.styles);
  if (!byTheme) {
    byTheme = new WeakMap();
    markdownCache.set(frame.styles, byTheme);
  }
  let md = byTheme.get(frame.theme);
  if (!md) {
    md = createMarkdown(frame.styles, frame.theme);
    byTheme.set(frame.theme, md);
  }
  return md;
}

// ---------------------------------------------------------------------------
// Text & span helpers

function drawSpread(frame, rect, leftSpans, rightText, rightStyle) {
  if (rect.rows <= 0 || rect.columns <= 0) return;
  const rightW = widthOf(rightText);
  const leftMax = rightW > 0 ? Math.max(0, rect.columns - rightW - 1) : rect.columns;
  const leftClip = { x: rect.x, y: rect.y, columns: leftMax, rows: 1 };
  let x = rect.x;
  for (const span of leftSpans) {
    if (x >= leftClip.x + leftClip.columns) break;
    x = text(frame, x, rect.y, span.text, span.style ?? 0, leftClip);
  }
  if (rightText && rect.columns > 0) {
    const shown = rightW > rect.columns ? truncate(rightText, rect.columns) : rightText;
    const rx = Math.max(rect.x, rect.x + rect.columns - widthOf(shown));
    text(frame, rx, rect.y, shown, rightStyle ?? frame.theme.muted, rect);
  }
}

function makeLine(frame, parts) {
  return parts.map(([str, style]) => ({
    text: String(str ?? ""),
    style: typeof style === "number" ? style : frame.styles.style(style || {}),
  }));
}

function indentLines(lines, prefix, styleId = 0) {
  if (!prefix) return lines;
  return lines.map((line) => [{ text: prefix, style: styleId }, ...line]);
}

function stateLabel(item) {
  switch (itemState(item)) {
    case "blocked":
      return "! Needs you";
    case "claimed":
      return "▸ Claimed";
    case "ready":
      return "○ Ready";
    case "waiting":
      return "· Waiting";
    case "completed":
      return "✓ Done";
    case "failed":
      return "✕ Failed";
    case "cancelled":
      return "– Cancelled";
    default:
      return "— Thread";
  }
}

function stateStyle(item, frame, themeMode) {
  const extra = accentStyles(themeMode);
  switch (itemState(item)) {
    case "blocked":
      return extra.warn;
    case "claimed":
      return frame.theme.primary;
    case "ready":
      return extra.info;
    case "completed":
      return frame.theme.success;
    case "failed":
      return frame.theme.destructive;
    default:
      return frame.theme.muted;
  }
}

// ---------------------------------------------------------------------------
// Schema Data Blocks -> Line[] (fused with createMarkdown output)

/** Hard-wrap preserving spaces (used for indented JSON). */
function chopPlain(str, width) {
  const max = Math.max(1, width);
  const out = [];
  let line = "";
  let used = 0;
  for (const ch of String(str ?? "")) {
    const w = widthOf(ch);
    if (used + w > max && line) {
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

function padEndCells(str, width) {
  const shown = truncate(str, width);
  const pad = Math.max(0, width - widthOf(shown));
  return shown + " ".repeat(pad);
}

/**
 * Renders one Board schema data block into tui `Line[]` for `drawLines`:
 * respects schema field order & description, marks unknown schemas, supports
 * raw JSON toggle, and turns URL values into clickable OSC 8 links.
 */
export function blockToLines(block, width, frame, { schemas = null, raw = false } = {}) {
  const theme = frame.theme;
  const barStyle = frame.styles.style(theme.border);
  const mutedStyle = frame.styles.style(theme.muted);
  const titleStyle = frame.styles.style(theme.primary);
  const codeStyle = frame.styles.style(theme.code);
  const barSpan = { text: "  │ ", style: barStyle };

  const schema = schemas?.get(blockId(block)) ?? null;
  const view = blockView(block, schema);
  const inner = Math.max(12, width - 4);
  const note = schemas && !schema ? "unknown schema" : view.description || "";

  const head = [barSpan, { text: truncate(view.title, inner), style: titleStyle }];
  const titleW = widthOf(view.title);
  if (note && inner - titleW > 6) {
    head.push({ text: "  " + truncate(note, inner - titleW - 2), style: mutedStyle });
  }
  const out = [head];

  if (raw) {
    const json = JSON.stringify(block?.data ?? null, null, 2) ?? "null";
    for (const jsonLine of json.split("\n")) {
      for (const piece of chopPlain(jsonLine, inner)) {
        out.push([barSpan, { text: piece, style: codeStyle }]);
      }
    }
    return out;
  }

  if (!view.rows.length) {
    out.push([barSpan, { text: "no fields", style: mutedStyle }]);
    return out;
  }

  const widest = Math.max(0, ...view.rows.map((r) => r.depth * 2 + widthOf(r.key)));
  const keyW = Math.max(1, Math.min(widest, 18, Math.floor(inner / 3)));
  const valueW = Math.max(8, inner - keyW - 2);

  for (const row of view.rows) {
    const keyText = " ".repeat(row.depth * 2) + row.key;
    if (row.value === "") {
      out.push([barSpan, { text: truncate(keyText, inner), style: mutedStyle }]);
      continue;
    }
    const url = URL_VALUE.test(row.value) ? row.value : null;
    const valStyle = url ? frame.styles.style({ ...theme.link, link: url }) : 0;
    const wrapped = wrap(row.value, valueW);
    const valLines = wrapped.length ? wrapped : [""];
    out.push([
      barSpan,
      { text: padEndCells(keyText, keyW) + "  ", style: mutedStyle },
      { text: valLines[0], style: valStyle },
    ]);
    for (const vl of valLines.slice(1)) {
      out.push([
        barSpan,
        { text: " ".repeat(keyW + 2), style: 0 },
        { text: vl, style: valStyle },
      ]);
    }
  }
  if (view.more) {
    out.push([barSpan, { text: `… ${view.more} more`, style: mutedStyle }]);
  }
  return out;
}

/** Message prose rendered with `createMarkdown`, interleaved with schema block cards. */
function messageToLines(message, width, frame, options = {}) {
  const md = getMarkdown(frame);
  const bodyW = Math.max(10, width - 2);
  const out = [];
  for (const seg of messageSegments(message)) {
    if (seg.kind === "block") {
      out.push(...blockToLines(seg.block, width, frame, options));
      continue;
    }
    const raw = seg.text.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
    if (!raw.trim()) continue;
    const mdLines = md.lines(raw, bodyW);
    out.push(...indentLines(mdLines, "  "));
  }
  return out.length ? out : [[{ text: "  ", style: 0 }]];
}

// ---------------------------------------------------------------------------
// Dashboard KPI cards (wide screens)

function drawKpiCards(frame, rect, summary, themeMode) {
  const theme = frame.theme;
  const extra = accentStyles(themeMode);
  const [c1, c2, c3] = split(rect, "columns", [-1, -1, -1], 1);
  const borderStyle = frame.styles.style(theme.border);
  const titleStyle = frame.styles.style(theme.muted);

  const drawMeterList = (boxRect, title, rows, emptyText, footerText) => {
    const inside = drawBox(frame.cells, boxRect, {
      border: "rounded",
      style: borderStyle,
      title,
      titleStyle,
    });
    if (inside.columns < 4 || inside.rows <= 0) return;
    const content = inset(inside, [0, 1]);
    const listRows = footerText && content.rows >= 2 ? content.rows - 1 : content.rows;
    if (rows.length === 0) {
      text(frame, content.x, content.y, truncate(emptyText, content.columns), theme.muted, content);
    } else {
      for (let i = 0; i < Math.min(rows.length, listRows); i++) {
        const row = rows[i];
        const y = content.y + i;
        const rightW = widthOf(row.right);
        const labelW = Math.min(11, Math.max(6, Math.floor(content.columns * 0.36)));
        const meterW = Math.max(3, content.columns - labelW - rightW - 2);
        const labelText = padEndCells(row.label, labelW);
        text(frame, content.x, y, labelText, 0, content);
        drawMeter(
          frame,
          { x: content.x + labelW + 1, y, columns: meterW, rows: 1 },
          row.ratio,
          { style: row.style, track: theme.muted },
        );
        const rx = content.x + labelW + 1 + meterW + 1;
        text(frame, rx, y, row.right, theme.muted, content);
      }
    }
    if (footerText && content.rows >= 2) {
      text(
        frame,
        content.x,
        content.y + content.rows - 1,
        truncate(footerText, content.columns),
        theme.muted,
        content,
      );
    }
  };

  const maxCh = Math.max(1, ...summary.channelStats.map((c) => c.total));
  drawMeterList(
    c1,
    "Channels",
    summary.channelStats.slice(0, 4).map((c) => ({
      label: c.channel,
      ratio: c.total / maxCh,
      right: `${c.active}/${c.total}`,
      style: c.blocked > 0 ? extra.warn : theme.primary,
    })),
    "No channels yet",
    "open / total",
  );

  const toneStyle = (tone) => {
    if (tone === "warn") return extra.warn;
    if (tone === "brand") return theme.primary;
    if (tone === "info") return extra.info;
    if (tone === "up") return theme.success;
    if (tone === "down") return theme.destructive;
    return theme.muted;
  };
  const maxSt = Math.max(1, ...summary.stateStats.map((s) => s.count));
  drawMeterList(
    c2,
    "Task states",
    summary.stateStats.slice(0, 4).map((s) => ({
      label: s.label,
      ratio: s.count / maxSt,
      right: String(s.count),
      style: toneStyle(s.tone),
    })),
    "No tasks",
    `${summary.counts.tasks} tasks · ${summary.counts.threads} threads`,
  );

  const maxAg = Math.max(1, ...summary.agentStats.map((a) => a.total));
  drawMeterList(
    c3,
    "Agents",
    summary.agentStats.slice(0, 4).map((a) => ({
      label: a.name,
      ratio: a.total / maxAg,
      right: formatAge(a.elapsedMs),
      style: a.active > 0 ? theme.primary : theme.success,
    })),
    "No agent activity yet",
    "active & elapsed",
  );
}

// ---------------------------------------------------------------------------
// Selected item preview card (wide screens)

function drawPreviewCard(frame, rect, state, selectedEntry) {
  const theme = frame.theme;
  const extra = accentStyles(state.themeMode);
  const borderStyle = frame.styles.style(theme.border);
  const titleStyle = frame.styles.style(theme.muted);
  const isActivity = state.view === "activity";
  const boxTitle = isActivity
    ? "Selected event"
    : selectedEntry && isTask(selectedEntry)
      ? "Selected task"
      : "Selected thread";

  const inside = drawBox(frame.cells, rect, {
    border: "rounded",
    style: borderStyle,
    title: boxTitle,
    titleStyle,
  });
  if (inside.columns < 6 || inside.rows < 2) return;
  const content = inset(inside, [0, 1]);
  const innerW = content.columns;
  const lines = [];

  if (!selectedEntry) {
    lines.push(makeLine(frame, [[isActivity ? "Waiting for activity events…" : "No item selected.", theme.muted]]));
    if (!isActivity) {
      lines.push([]);
      lines.push(makeLine(frame, [["Press Ctrl+B or Ctrl+K to create a task.", theme.muted]]));
    }
    drawLines(frame, content, lines, 0);
    return;
  }

  if (isActivity) {
    const toneStyle =
      selectedEntry.tone === "warn"
        ? extra.warn
        : selectedEntry.tone === "up"
          ? theme.success
          : selectedEntry.tone === "down"
            ? theme.destructive
            : selectedEntry.tone === "brand"
              ? theme.primary
              : theme.muted;
    lines.push(makeLine(frame, [[selectedEntry.label, toneStyle], [` · ${selectedEntry.type}`, theme.muted]]));
    lines.push(
      makeLine(frame, [
        [`${selectedEntry.channel || "board"} · ${shortId(selectedEntry.rootId)} · ${formatClock(selectedEntry.createdMs)}`, theme.muted],
      ]),
    );
    lines.push(makeLine(frame, [[selectedEntry.actor || "—", theme.heading]]));
    lines.push([]);
    for (const l of wrap(selectedEntry.detail || selectedEntry.summary || "", innerW).slice(0, 6)) {
      lines.push(makeLine(frame, [[l, 0]]));
    }
    if (selectedEntry.rootText && selectedEntry.rootText !== selectedEntry.summary) {
      lines.push([]);
      lines.push(makeLine(frame, [["Thread:", theme.muted]]));
      for (const l of wrap(selectedEntry.rootText, innerW).slice(0, 3)) {
        lines.push(makeLine(frame, [[l, theme.muted]]));
      }
    }
  } else {
    const msg = selectedEntry.message;
    const task = msg.task;
    for (const tl of wrap(itemTitle(selectedEntry), innerW).slice(0, 3)) {
      lines.push(makeLine(frame, [[tl, theme.heading]]));
    }
    lines.push(
      makeLine(frame, [
        [`${msg.channel} · ${shortId(msg.id)} · ${formatAge(itemElapsedMs(selectedEntry, state.now))}`, theme.muted],
      ]),
    );
    const who = task?.claim?.actor || task?.claim?.by
      ? `claimed by ${actorName(selectedEntry)}`
      : task?.for
        ? `for ${profileFromActor(task.for)}`
        : `by ${actorName(selectedEntry)}`;
    lines.push(
      makeLine(frame, [
        [stateLabel(selectedEntry), stateStyle(selectedEntry, frame, state.themeMode)],
        [` · ${who}`, theme.muted],
      ]),
    );

    if (task?.blocked?.reason) {
      lines.push([]);
      lines.push(makeLine(frame, [["Blocked:", extra.warn]]));
      for (const bl of wrap(task.blocked.reason, innerW).slice(0, 3)) {
        lines.push(makeLine(frame, [[bl, extra.warn]]));
      }
    } else if (task?.result) {
      lines.push([]);
      lines.push(makeLine(frame, [["Result:", theme.success]]));
      for (const rl of wrap(task.result, innerW).slice(0, 3)) {
        lines.push(makeLine(frame, [[rl, 0]]));
      }
    } else if (task?.reason) {
      lines.push([]);
      lines.push(makeLine(frame, [["Reason:", theme.destructive]]));
      for (const rl of wrap(task.reason, innerW).slice(0, 2)) {
        lines.push(makeLine(frame, [[rl, 0]]));
      }
    }

    const labels = userLabels(selectedEntry);
    if (labels.length > 0) {
      lines.push([]);
      const labelStr = labels.map(([k, v]) => `${k}=${v}`).join("  ");
      lines.push(makeLine(frame, [[truncate(`Labels: ${labelStr}`, innerW), theme.muted]]));
    }

    if (selectedEntry.last?.text) {
      lines.push([]);
      const lastBy = selectedEntry.last.by?.profile || selectedEntry.last.author?.name || "reply";
      lines.push(makeLine(frame, [[`Latest (${selectedEntry.replies || 1} · ${lastBy}):`, theme.muted]]));
      for (const rl of wrap(messageText(selectedEntry.last), innerW).slice(0, 3)) {
        lines.push(makeLine(frame, [[rl, theme.muted]]));
      }
    } else {
      const rest = messageText(msg).trim();
      if (rest.length > itemTitle(selectedEntry).length + 2) {
        lines.push([]);
        for (const bl of wrap(rest, innerW).slice(1, 4)) {
          lines.push(makeLine(frame, [[bl, theme.muted]]));
        }
      }
    }
  }

  const bodyArea = { x: content.x, y: content.y, columns: content.columns, rows: Math.max(1, content.rows - 1) };
  drawLines(frame, bodyArea, lines, 0);
  const hint = !isActivity && needsYou(selectedEntry)
    ? "↵ Open · ^U Unblock · ^A Reply · ^K Actions"
    : "↵ Open · ^A Reply · ^K Actions";
  text(
    frame,
    content.x,
    content.y + content.rows - 1,
    truncate(hint, content.columns),
    theme.muted,
    content,
  );
}

// ---------------------------------------------------------------------------
// Table columns & rows builders

function buildTableData(state, leftW) {
  const isActivity = state.view === "activity";
  if (isActivity) {
    const showChannel = leftW >= 64;
    const showActor = leftW >= 74;
    const columns = [
      { label: "Time", width: 8 },
      ...(showChannel ? [{ label: "Channel", width: 11 }] : []),
      { label: "Event", width: 8 },
      ...(showActor ? [{ label: "Actor", width: 10 }] : []),
      { label: "Activity" },
    ];
    const rows = (state.visibleActivities || []).map((ev, idx) => ({
      value: ev.cursor || `${ev.rootId || "ev"}:${idx}`,
      entry: ev,
      cells: [
        formatClock(ev.createdMs),
        ...(showChannel ? [ev.channel || ""] : []),
        ev.label || "",
        ...(showActor ? [ev.actor || ""] : []),
        ev.summary || "",
      ],
    }));
    return { columns, rows };
  }

  const showChannel = leftW >= 68;
  const showAgent = leftW >= 76;
  const showAge = leftW >= 58;
  const columns = [
    ...(showChannel ? [{ label: "Channel", width: 11 }] : []),
    { label: "Task / Thread" },
    { label: "State", width: 11 },
    ...(showAgent ? [{ label: "Agent/For", width: 11 }] : []),
    ...(showAge ? [{ label: "Elapsed", width: 8, align: "right" }] : []),
  ];
  const rows = (state.visible || []).map((item) => {
    const replySuffix = item.replies > 0 ? ` (${item.replies})` : "";
    const who = item.message?.task?.for
      ? `→${profileFromActor(item.message.task.for)}`
      : actorName(item);
    return {
      value: item.message.id,
      entry: item,
      cells: [
        ...(showChannel ? [item.message.channel || ""] : []),
        itemTitle(item) + replySuffix,
        stateLabel(item),
        ...(showAgent ? [who] : []),
        ...(showAge ? [formatAge(itemElapsedMs(item, state.now))] : []),
      ],
    };
  });
  return { columns, rows };
}

// ---------------------------------------------------------------------------
// Dashboard view

export function drawDashboard(frame, state, callbacks) {
  const theme = frame.theme;
  const extra = accentStyles(state.themeMode);
  const W = frame.rect.columns;
  const H = frame.rect.rows;
  const summary = summarize(state.items || [], state.channels || [], state.channel, state.now || Date.now());

  const showCards = W >= 96 && H >= 26;
  const narrowToolbar = W < 86;
  const showTaskFilter = state.view === "tasks";
  const hasBanner = Boolean(state.error || state.notice);

  // Row layout calculation
  const rowSizes = [
    1, // Header
    1, // Channel Tabs
    ...(showCards ? [7] : [1]), // KPI cards on wide screens, compact summary on small screens
    1, // Views Tabs (+ State Tabs & Filter Input on wide screens)
    ...(narrowToolbar ? [1] : []), // Search (+ State Tabs) on second bar on narrow screens
    -1, // Main body (Table + optional preview card)
    ...(hasBanner ? [1] : []), // Notice / Error
    1, // Footer hints
  ];
  const rects = split(frame.rect, "rows", rowSizes);
  let rIdx = 0;
  const headerRect = rects[rIdx++];
  const channelRect = rects[rIdx++];
  const kpiOrSummaryRect = rects[rIdx++];
  const toolbarRect = rects[rIdx++];
  const toolbar2Rect = narrowToolbar ? rects[rIdx++] : null;
  const bodyRect = rects[rIdx++];
  const bannerRect = hasBanner ? rects[rIdx++] : null;
  const footerRect = rects[rIdx++];

  // Compute main body split
  const twoCol = W >= 100;
  const rightW = twoCol ? Math.min(44, Math.max(32, Math.floor(W * 0.32))) : 0;
  const [tableRect, previewRect] = twoCol
    ? split(bodyRect, "columns", [-1, rightW], 1)
    : [bodyRect, null];

  // Build table data
  const { columns, rows } = buildTableData(state, tableRect.columns);
  const currentHighlighted = rows.some((r) => r.value === state.selectedKey)
    ? state.selectedKey
    : (rows[0]?.value ?? "");
  if (currentHighlighted !== state.selectedKey) {
    state.selectedKey = currentHighlighted;
  }

  // 1) Draw Table FIRST so it receives default focus on startup and after closing dialogs.
  Table.Root(
    frame,
    {
      id: "items",
      label: state.view === "activity" ? "Activity" : state.view === "threads" ? "Threads" : "Tasks",
      columns,
      rows,
      value: "",
      highlighted: currentHighlighted,
      loop: false,
      onHighlight: (val) => {
        state.selectedKey = val;
      },
      onValueChange: (val) => {
        state.selectedKey = val;
        callbacks.onActivateRow?.(val);
      },
    },
    (root) => Table.Content(root, tableRect),
  );

  // Empty state hint inside table body area (below header row)
  if (rows.length === 0 && tableRect.rows >= 2) {
    const emptyMsg = state.loading
      ? "Loading board channels and tasks…"
      : state.query
        ? `No items match "${state.query}". Press Esc to clear filter.`
        : state.view === "activity"
          ? "Waiting for live events from vb tail…"
          : "No items in this view. Press Ctrl+B or Ctrl+K to create a task.";
    text(
      frame,
      tableRect.x,
      tableRect.y + 1,
      truncate(emptyMsg, tableRect.columns),
      theme.muted,
      tableRect,
    );
  }

  // 2) Toolbar: Search Input + View Tabs + Task State Tabs
  const activityCount = (state.channel
    ? (state.activities || []).filter((a) => a.channel === state.channel)
    : (state.activities || [])).length;
  const viewCounts = {
    activity: activityCount,
    tasks: summary.counts.tasks,
    threads: summary.counts.all,
  };
  const viewItems = VIEWS.map((v) => ({
    value: v.id,
    label: `${v.label} ${viewCounts[v.id] ?? 0}`,
  }));
  const filterItems = TASK_FILTERS.map((f) => ({
    value: f.id,
    label: f.label,
  }));

  let viewTabsRect;
  let stateTabsRect = null;
  let searchRect;
  if (narrowToolbar) {
    viewTabsRect = toolbarRect;
    if (showTaskFilter && toolbar2Rect.columns >= 52) {
      [stateTabsRect, searchRect] = split(toolbar2Rect, "columns", [32, -1], 1);
    } else {
      searchRect = toolbar2Rect;
    }
  } else {
    const viewW = viewItems.reduce((acc, it) => acc + widthOf(` ${it.label} `), 0);
    if (showTaskFilter) {
      const stateW = filterItems.reduce((acc, it) => acc + widthOf(` ${it.label} `), 0);
      [viewTabsRect, stateTabsRect, searchRect] = split(
        toolbarRect,
        "columns",
        [viewW, stateW, -1],
        2,
      );
    } else {
      [viewTabsRect, searchRect] = split(toolbarRect, "columns", [viewW, -1], 2);
    }
  }

  // Filter Input (live filtering as you type; Enter jumps focus back to Table)
  if (searchRect && searchRect.columns >= 8) {
    const [prefixRect, fieldRect] = split(searchRect, "columns", [2, -1]);
    text(frame, prefixRect.x, prefixRect.y, "/ ", state.query ? extra.warn : theme.muted, prefixRect);
    Input.Root(
      frame,
      {
        id: "search",
        label: "Filter",
        value: state.query || "",
        placeholder: "Filter…",
        onValueChange: (val) => {
          callbacks.onQueryChange?.(val);
        },
        onSubmit: () => {
          frame.focused = "items/content";
        },
      },
      (root) => Input.Field(root, fieldRect),
    );
  }

  // 3) Channel Tabs
  const channelItems = [
    { value: ALL_CHANNELS, label: "All channels" },
    ...(state.channels || []).map((c) => ({ value: c, label: c })),
  ];
  Tabs.Root(
    frame,
    {
      id: "channels",
      label: "Channels",
      items: channelItems,
      value: state.channel ?? ALL_CHANNELS,
      onValueChange: (val) => {
        callbacks.onChannelChange?.(val === ALL_CHANNELS ? null : val);
      },
    },
    (root) => Tabs.List(root, channelRect),
  );

  // 4) View Tabs
  Tabs.Root(
    frame,
    {
      id: "views",
      label: "Views",
      items: viewItems,
      value: state.view,
      onValueChange: (val) => {
        callbacks.onViewChange?.(val);
      },
    },
    (root) => Tabs.List(root, viewTabsRect),
  );

  // 5) Task state filter Tabs (when on Tasks view)
  if (stateTabsRect && stateTabsRect.columns >= 12) {
    Tabs.Root(
      frame,
      {
        id: "task-filter",
        label: "Task state",
        items: filterItems,
        value: state.taskFilter || "all",
        onValueChange: (val) => {
          callbacks.onTaskFilterChange?.(val);
        },
      },
      (root) => Tabs.List(root, stateTabsRect),
    );
  }

  // 6) Header row
  const liveSpan = state.loading
    ? { text: "◐ syncing…", style: extra.warn }
    : state.live
      ? { text: "● live", style: theme.success }
      : { text: "○ idle", style: theme.muted };
  const handle = state.whoami?.handle ? `@${state.whoami.handle}` : "";
  const rightMeta = `${W}×${H}${handle ? " · " + handle : ""} · ${state.themeMode || "auto"}`;
  drawSpread(
    frame,
    headerRect,
    [
      { text: "VERCEL BOARD", style: theme.primary },
      { text: `  As of ${formatClock(state.fetchedAt || state.now || Date.now())}  `, style: theme.muted },
      liveSpan,
    ],
    rightMeta,
    theme.muted,
  );

  // 7) KPI cards (wide) or compact counter line (narrow)
  if (showCards) {
    drawKpiCards(frame, kpiOrSummaryRect, summary, state.themeMode);
  } else {
    const c = summary.counts;
    drawSpread(
      frame,
      kpiOrSummaryRect,
      [
        { text: `${c.active} active`, style: theme.primary },
        { text: " · ", style: theme.muted },
        { text: `${c.needsYou} need you`, style: c.needsYou > 0 ? extra.warn : theme.muted },
        { text: " · ", style: theme.muted },
        { text: `${c.ready + c.waiting} ready`, style: extra.info },
        { text: " · ", style: theme.muted },
        { text: `${c.completed} completed`, style: theme.muted },
      ],
      state.query ? `/${state.query}` : "",
      extra.warn,
    );
  }

  // 8) Right preview card (wide)
  if (previewRect) {
    const selectedRow = rows.find((r) => r.value === currentHighlighted) || null;
    drawPreviewCard(frame, previewRect, state, selectedRow?.entry ?? null);
  }

  // 9) Optional notice / error banner
  if (bannerRect) {
    const isErr = Boolean(state.error);
    const msg = isErr ? `! ${state.error}` : `✓ ${state.notice}`;
    text(
      frame,
      bannerRect.x,
      bannerRect.y,
      truncate(msg, bannerRect.columns),
      isErr ? theme.destructive : theme.success,
      bannerRect,
    );
  }

  // 10) Footer hints
  const selIdx = rows.findIndex((r) => r.value === currentHighlighted);
  const countText = rows.length > 0 ? `${selIdx + 1}/${rows.length}` : "0/0";
  const hints = W >= 132
    ? "Tab Focus · ↑↓ Select · ↵ Open · ^K Actions · ^B New · ^A Reply · ^U Unblock · ^G For · ^D Done · ^F Filter · ^R Refresh · ^Q Quit"
    : W >= 92
      ? "Tab Focus · ↑↓ Select · ↵ Open · ^K Actions · ^B New · ^A Reply · ^F Filter · ^R Refresh · ^Q Quit"
      : "Tab Focus · ↑↓ Sel · ↵ Open · ^K Actions · ^Q Quit";
  drawSpread(frame, footerRect, [{ text: hints, style: theme.muted }], countText, theme.muted);
}

// ---------------------------------------------------------------------------
// Thread detail view (inline in Dashboard or standalone `board-tui thread <id>`)

export function buildThreadLines(threadData, ui, width, frame, themeMode = "auto") {
  const theme = frame.theme;
  const extra = accentStyles(themeMode);
  const msg = threadData.message;
  const replies = threadData.replies || [];
  const item = { message: msg, replies: replies.length, last: replies.at(-1) || null };
  const blockOptions = { schemas: ui.schemas || null, raw: Boolean(ui.raw) };
  const task = msg.task;
  const content = [];

  content.push(
    makeLine(frame, [
      [msg.author?.name || actorName(item), theme.heading],
      [` · ${formatClock(Date.parse(msg.createdAt || "") || Date.now())}`, theme.muted],
    ]),
  );
  content.push(...messageToLines(msg, width, frame, blockOptions));

  if (task?.blocked?.reason) {
    content.push([]);
    for (const l of wrap(`Blocked (${task.blocked.kind || "needs_input"}): ${task.blocked.reason}`, Math.max(10, width - 2))) {
      content.push(makeLine(frame, [[`  ${l}`, extra.warn]]));
    }
  }
  if (task?.result) {
    content.push([]);
    for (const l of wrap(`Completed result: ${task.result}`, Math.max(10, width - 2))) {
      content.push(makeLine(frame, [[`  ${l}`, theme.success]]));
    }
  }
  if (task?.reason) {
    content.push([]);
    for (const l of wrap(`Reason: ${task.reason}`, Math.max(10, width - 2))) {
      content.push(makeLine(frame, [[`  ${l}`, theme.destructive]]));
    }
  }

  for (const rep of replies) {
    content.push([]);
    const who = rep.by?.profile || rep.author?.name || "user";
    const ts = rep.createdAt ? formatClock(Date.parse(rep.createdAt)) : "";
    content.push(makeLine(frame, [[who, theme.primary], [` · ${ts}`, theme.muted]]));
    content.push(...messageToLines(rep, width, frame, blockOptions));
    if (rep.attachments?.length) {
      content.push(makeLine(frame, [[`  [${rep.attachments.length} attachment(s)]`, theme.muted]]));
    }
  }

  return content;
}

export function drawThreadScreen(frame, threadData, ui, callbacks = {}, themeMode = "auto") {
  const theme = frame.theme;
  const W = frame.rect.columns;
  const hasBanner = Boolean(ui.error || ui.notice);

  if (!threadData?.message) {
    const [hdr, body, footer] = split(frame.rect, "rows", [1, -1, 1]);
    text(frame, hdr.x, hdr.y, "THREAD", theme.primary, hdr);
    const status = ui.loading ? "Loading thread…" : ui.error || "Thread not found.";
    text(frame, body.x, body.y + 1, truncate(status, body.columns), ui.error ? theme.destructive : theme.muted, body);
    drawSpread(frame, footer, [{ text: "Esc Back · r Refresh · q Quit", style: theme.muted }], "", theme.muted);
    return { maxScroll: 0, scrollApi: null };
  }

  const msg = threadData.message;
  const replies = threadData.replies || [];
  const item = { message: msg, replies: replies.length, last: replies.at(-1) || null };
  const task = msg.task;

  const rects = split(frame.rect, "rows", [
    1, // Header
    1, // Meta
    1, // Rule
    -1, // ScrollArea
    ...(hasBanner ? [1] : []),
    1, // Footer
  ]);
  let idx = 0;
  const headerRect = rects[idx++];
  const metaRect = rects[idx++];
  const ruleRect = rects[idx++];
  const bodyRect = rects[idx++];
  const bannerRect = hasBanner ? rects[idx++] : null;
  const footerRect = rects[idx++];

  // Header
  drawSpread(
    frame,
    headerRect,
    [
      { text: msg.channel || "thread", style: theme.primary },
      { text: `  ${shortId(msg.id)}  `, style: theme.muted },
      { text: stateLabel(item), style: stateStyle(item, frame, themeMode) },
    ],
    `${replies.length} replies`,
    theme.muted,
  );

  // Meta
  const metaParts = [
    `by ${actorName(item)}`,
    ...(task?.for ? [`for ${profileFromActor(task.for)}`] : []),
    ...userLabels(item).map(([k, v]) => `${k}=${v}`),
  ];
  text(frame, metaRect.x, metaRect.y, truncate(metaParts.join(" · "), metaRect.columns), theme.muted, metaRect);

  // Rule
  text(frame, ruleRect.x, ruleRect.y, "─".repeat(Math.max(0, ruleRect.columns)), theme.border, ruleRect);

  // Scrollable content (leave 1 col for ScrollArea scrollbar when needed)
  const contentW = Math.max(16, bodyRect.columns - 1);
  const contentLines = buildThreadLines(threadData, ui, contentW, frame, themeMode);
  const maxScroll = Math.max(0, contentLines.length - bodyRect.rows);
  let currentOffset = Math.max(0, Math.min(ui.scroll || 0, maxScroll));

  ScrollArea.Root(
    frame,
    {
      id: "thread-scroll",
      label: "Thread",
      total: contentLines.length,
      offset: currentOffset,
      onOffsetChange: (next) => {
        currentOffset = next;
        ui.scroll = next;
        callbacks.onScrollChange?.(next);
      },
    },
    (root) => {
      ScrollArea.Viewport(root, bodyRect, (viewport) => {
        drawLines(frame, viewport.rect, contentLines, viewport.api.offset());
      });
    },
  );

  if (bannerRect) {
    const isErr = Boolean(ui.error);
    const bannerText = isErr ? `! ${ui.error}` : `✓ ${ui.notice}`;
    text(
      frame,
      bannerRect.x,
      bannerRect.y,
      truncate(bannerText, bannerRect.columns),
      isErr ? theme.destructive : theme.success,
      bannerRect,
    );
  }

  const hasBlocks = blockIds([msg, ...replies]).length > 0;
  const rawHint = hasBlocks ? (ui.raw ? " · v Fields" : " · v JSON") : "";
  const standalone = Boolean(ui.standalone);
  const hints = standalone
    ? `Esc/q Close · ↑↓ Scroll · y Copy ID · r Refresh${rawHint} · t Theme`
    : needsYou(item)
      ? `Esc Back · ↑↓ Scroll · u Unblock · a Reply · f For · c Done · y Copy ID · r Refresh${rawHint}`
      : `Esc Back · ↑↓ Scroll · a Reply · f For · c Done · y Copy ID · r Refresh${rawHint}`;
  const pct = maxScroll > 0 ? `${Math.round((currentOffset / maxScroll) * 100)}%` : "end";
  drawSpread(frame, footerRect, [{ text: hints, style: theme.muted }], pct, theme.muted);

  return { maxScroll };
}

// ---------------------------------------------------------------------------
// Composer Modal (`Dialog` + `Input` + `Textarea`)

export function drawComposerDialog(frame, modal, callbacks) {
  if (!modal) return;
  const theme = frame.theme;
  const W = frame.rect.columns;
  const H = frame.rect.rows;
  const boxW = Math.min(Math.max(40, W - 4), Math.max(48, Math.floor(W * 0.74)));

  // Compute height required for fields
  const fieldHeights = modal.fields.map((f) => (f.multiline ? (modal.fields.length === 1 ? 6 : 4) : 1));
  const subtitleRows = modal.subtitle ? 2 : 0;
  const errorRows = modal.error ? 2 : 0;
  const fieldsTotal = fieldHeights.reduce((sum, h) => sum + 1 + h + 1, 0);
  const idealH = 2 + subtitleRows + fieldsTotal + errorRows + 1;
  const boxH = Math.max(8, Math.min(H - 2, idealH));
  const dialogRect = center(frame.rect, boxW, boxH);

  Dialog.Root(
    frame,
    {
      id: "composer",
      label: modal.title || "Composer",
      title: modal.title || "Composer",
      open: true,
      onOpenChange: (open) => {
        if (!open) callbacks.onClose?.();
      },
    },
    (root) => {
      Dialog.Content(root, dialogRect, (content) => {
        const inner = inset(content.rect, [0, 1]);
        if (inner.columns < 10 || inner.rows < 3) return;
        let y = inner.y;
        const bottomY = inner.y + inner.rows - 1;

        if (modal.subtitle && y < bottomY - 1) {
          text(frame, inner.x, y, truncate(modal.subtitle, inner.columns), theme.muted, inner);
          y += 2;
        }

        const isSingle = modal.fields.length === 1;

        for (let i = 0; i < modal.fields.length && y < bottomY - 1; i++) {
          const f = modal.fields[i];
          const avail = Math.max(1, bottomY - y - (modal.error ? 2 : 1));
          const wantedH = Math.min(fieldHeights[i], Math.max(1, avail - 1));
          const fieldId = `modal-${f.key}`;
          const focused = frame.focused === `${fieldId}/field`;

          text(
            frame,
            inner.x,
            y,
            truncate(`${f.label}:`, inner.columns),
            focused ? theme.primary : theme.muted,
            inner,
          );
          y += 1;

          const fieldRect = { x: inner.x, y, columns: inner.columns, rows: wantedH };
          if (f.multiline) {
            Textarea.Root(
              frame,
              {
                id: fieldId,
                label: f.label,
                value: f.value,
                placeholder: f.placeholder || "",
                submitShortcut: isSingle ? "enter" : "mod+enter",
                onValueChange: (val) => {
                  f.value = val;
                  modal.error = "";
                },
                onSubmit: () => {
                  callbacks.onSubmit?.();
                },
              },
              (taRoot) => Textarea.Field(taRoot, fieldRect),
            );
          } else {
            Input.Root(
              frame,
              {
                id: fieldId,
                label: f.label,
                value: f.value,
                placeholder: f.placeholder || "",
                onValueChange: (val) => {
                  f.value = val;
                  modal.error = "";
                },
                onSubmit: () => {
                  callbacks.onSubmit?.();
                },
              },
              (inRoot) => Input.Field(inRoot, fieldRect),
            );
          }
          y += wantedH + 1;
        }

        if (modal.error && y <= bottomY - 1) {
          text(frame, inner.x, Math.min(y, bottomY - 1), truncate(`! ${modal.error}`, inner.columns), theme.destructive, inner);
        }

        const footerHint = isSingle
          ? modal.fields[0].multiline
            ? "Enter Submit · Shift+Enter Newline · Esc Cancel"
            : "Enter Submit · Esc Cancel"
          : "Tab Next field · Ctrl+Enter or Enter (input) Submit · Esc Cancel";
        text(frame, inner.x, bottomY, truncate(footerHint, inner.columns), theme.muted, inner);
      });
    },
  );
}

// ---------------------------------------------------------------------------
// Actions Command Palette (`Dialog` + `Listbox`)

export function drawActionsDialog(frame, actionsList, callbacks) {
  if (!actionsList || actionsList.length === 0) return;
  const theme = frame.theme;
  const boxW = Math.min(54, Math.max(36, frame.rect.columns - 6));
  const boxH = Math.min(frame.rect.rows - 4, actionsList.length + 5);
  const dialogRect = center(frame.rect, boxW, boxH);

  Dialog.Root(
    frame,
    {
      id: "actions-dialog",
      label: "Actions",
      title: "Actions",
      open: true,
      onOpenChange: (open) => {
        if (!open) callbacks.onClose?.();
      },
    },
    (root) => {
      Dialog.Content(root, dialogRect, (content) => {
        const inner = inset(content.rect, [0, 1]);
        if (inner.rows < 2 || inner.columns < 10) return;
        const [listRect, footerRect] = split(inner, "rows", [-1, 1]);
        Listbox.Root(
          frame,
          {
            id: "actions",
            label: "Actions",
            items: actionsList.map((a) => ({ value: a.id, label: a.label })),
            value: "",
            onValueChange: (id) => {
              callbacks.onSelect?.(id);
            },
          },
          (lbRoot) => Listbox.Content(lbRoot, listRect),
        );
        text(
          frame,
          footerRect.x,
          footerRect.y,
          truncate("↑↓ Select · Type to jump · ↵ Run · Esc Close", footerRect.columns),
          theme.muted,
          footerRect,
        );
      });
    },
  );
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

function cliGuidanceLines(frame, setup, width) {
  const theme = frame.theme;
  const out = [];
  if (setup?.hint) {
    for (const line of wrap(setup.hint, width)) {
      out.push(makeLine(frame, [[line, theme.muted]]));
    }
  }
  for (const step of setup?.next || []) {
    for (const line of wrap(`→ ${step}`, width)) {
      out.push(makeLine(frame, [[line, theme.primary]]));
    }
  }
  return out;
}

export function drawSetupScreen(frame, setup) {
  const theme = frame.theme;
  const W = frame.rect.columns;
  const H = frame.rect.rows;
  const [headerRect, middleRect, footerRect] = split(frame.rect, "rows", [1, -1, 1]);

  drawSpread(frame, headerRect, [{ text: "VERCEL BOARD", style: theme.primary }], "setup", theme.muted);

  const boxW = Math.min(Math.max(36, W - 4), Math.max(48, Math.min(78, W - 4)));
  const innerW = Math.max(16, boxW - 4);

  let title = "Board Setup Required";
  let lines = [];
  let footer = "r Retry · q Quit";

  if (setup.kind === "missing_cli") {
    title = "Install Vercel CLI / Board";
    const packages = setup.packages?.length ? setup.packages : ["vercel", "@vercel/board"];
    const command = `npm install -g ${packages.join(" ")}`;
    const failed = setup.install?.status === "failed";
    lines = [
      makeLine(frame, [["board-tui needs `vb` (@vercel/board) or `vercel` CLI on PATH.", theme.heading]]),
      [],
    ];
    if (failed) {
      lines.push(makeLine(frame, [[`Install failed (${setup.install.reason}).`, theme.destructive]]));
      for (const l of wrap(setup.install.hint || "", innerW)) {
        lines.push(makeLine(frame, [[l, theme.muted]]));
      }
      lines.push(
        [],
        makeLine(frame, [["Run it yourself, then press r:", theme.muted]]),
        makeLine(frame, [[`   ${command}`, theme.primary]]),
        [],
        makeLine(frame, [["Or press i to try again.", theme.muted]]),
      );
    } else {
      lines.push(
        makeLine(frame, [["Press i to install it now, which runs:", theme.muted]]),
        makeLine(frame, [[`   ${command}`, theme.primary]]),
        [],
        makeLine(frame, [["Or run it yourself and press r to retry.", theme.muted]]),
        makeLine(frame, [["Then log in with `vercel login` (board-tui will offer it next).", theme.muted]]),
      );
    }
    footer = "i Install · r Retry · q Quit";
  } else if (setup.kind === "not_logged_in" && !offersVercelLogin(setup)) {
    title = "Board didn't accept your credentials";
    lines = [
      makeLine(frame, [[setup.message || "The board didn't accept your credentials.", theme.heading]]),
      [],
      ...cliGuidanceLines(frame, setup, innerW),
    ];
  } else if (setup.kind === "not_logged_in") {
    title = "Log in to Vercel";
    lines = [
      makeLine(frame, [["You're not logged in to Vercel yet.", theme.heading]]),
      [],
      makeLine(frame, [["Run login in your browser:", theme.muted]]),
      makeLine(frame, [["   vercel login", theme.primary]]),
      [],
      makeLine(frame, [["Or press `l` right now to start `vercel login` here.", theme.muted]]),
      makeLine(frame, [["Once signed in, board-tui connects to your team's Board automatically.", theme.muted]]),
    ];
    footer = "l Run vercel login · r Retry · q Quit";
  } else if (setup.kind === "no_board") {
    title = "Select a Vercel Board";
    lines = [
      makeLine(frame, [["Logged in, but no default board was found for this directory.", theme.heading]]),
      [],
      makeLine(frame, [["Pick one of these:", theme.muted]]),
      makeLine(frame, [["   board-tui --scope <team-slug>", theme.primary]]),
      makeLine(frame, [["   board-tui --url <BOARD_URL>", theme.primary]]),
      [],
      makeLine(frame, [["Or link a project (`vercel link`) / run `board-tui doctor`.", theme.muted]]),
    ];
  } else {
    title = "Could not connect to Board";
    const guidance = cliGuidanceLines(frame, setup, innerW);
    lines = [
      makeLine(frame, [[truncate(setup.message || "Unknown error", innerW), theme.destructive]]),
      [],
      ...(guidance.length ? [...guidance, []] : []),
      makeLine(frame, [["Run `board-tui doctor` to inspect CLI, login, and board status.", theme.muted]]),
    ];
  }

  const boxH = Math.min(Math.max(6, middleRect.rows), lines.length + 4);
  const boxRect = center(middleRect, boxW, boxH);
  const inside = drawBox(frame.cells, boxRect, {
    border: "rounded",
    style: frame.styles.style(theme.border),
    title,
    titleStyle: frame.styles.style(theme.heading),
  });
  const inner = inset(inside, [0, 1]);
  if (inner.rows >= 2) {
    const [bodyArea, boxFooter] = split(inner, "rows", [-1, 1]);
    drawLines(frame, bodyArea, lines, 0);
    text(frame, boxFooter.x, boxFooter.y, truncate(footer, boxFooter.columns), theme.muted, boxFooter);
  } else {
    drawLines(frame, inner, lines, 0);
  }

  drawSpread(frame, footerRect, [{ text: footer, style: theme.muted }], "board-tui", theme.muted);
}

// ---------------------------------------------------------------------------
// App-level view & key dispatcher (shared between runApp and createTestApp)

export function createBoardView(state, actions) {
  function buildActionItems() {
    const item = actions.currentItem?.();
    const list = [
      { id: "new-task", label: "New Task… (Ctrl+B)" },
      { id: "new-thread", label: "New Thread…" },
    ];
    if (item) {
      list.push({ id: "reply", label: "Reply to Thread… (Ctrl+A)" });
      if (itemState(item) === "blocked") {
        list.push({ id: "unblock", label: "Approve & Unblock… (Ctrl+U)" });
      }
      if (isTask(item)) {
        list.push({ id: "assign", label: "Assign Task (for)… (Ctrl+G)" });
        list.push({ id: "complete", label: "Complete Task… (Ctrl+D)" });
      }
      if (state.mode === "dashboard" && actions.canOpenRex?.()) {
        list.push({ id: "open-rex", label: "Open in Rex Layer (Ctrl+O)" });
      }
      list.push({ id: "copy-id", label: "Copy Thread ID (Ctrl+Y)" });
    }
    if (state.mode === "thread" && state.thread?.data?.message) {
      const msgs = [state.thread.data.message, ...(state.thread.data.replies || [])];
      if (blockIds(msgs).length > 0) {
        list.push({
          id: "toggle-raw",
          label: state.thread.raw ? "Show Data Blocks as Fields (v)" : "Show Data Blocks as JSON (v)",
        });
      }
    }
    list.push(
      { id: "theme", label: `Switch Theme (now: ${state.themeMode}) (Ctrl+T)` },
      { id: "refresh", label: "Refresh Board (Ctrl+R)" },
      { id: "reload", label: "Reload board-tui (Ctrl+L)" },
      { id: "quit", label: "Quit (Ctrl+Q)" },
    );
    return list;
  }

  function view(frame) {
    frame.theme = resolveTheme(state.themeMode);
    state.now = Date.now();

    if (state.setup) {
      drawSetupScreen(frame, state.setup);
      return;
    }

    if (state.mode === "thread") {
      const res = drawThreadScreen(
        frame,
        state.thread.data,
        { ...state.thread, schemas: state.schemas },
        {
          onScrollChange: (next) => {
            state.thread.scroll = next;
          },
        },
        state.themeMode,
      );
      state.thread.maxScroll = res.maxScroll;
    } else {
      drawDashboard(frame, state, {
        onChannelChange: (channel) => actions.setChannel?.(channel),
        onViewChange: (viewId) => actions.setView?.(viewId),
        onTaskFilterChange: (tf) => actions.setTaskFilter?.(tf),
        onQueryChange: (q) => actions.setQuery?.(q),
        onActivateRow: (val) => actions.openRow?.(val),
      });
    }

    if (state.actionsOpen) {
      drawActionsDialog(frame, buildActionItems(), {
        onClose: () => {
          state.actionsOpen = false;
        },
        onSelect: (id) => {
          state.actionsOpen = false;
          actions.runAction?.(id, frame);
        },
      });
    } else if (state.modal) {
      drawComposerDialog(frame, state.modal, {
        onClose: () => actions.closeModal?.(),
        onSubmit: () => actions.submitModal?.(),
      });
    }
  }

  function keys(key, frame) {
    // Setup / onboarding screen keys
    if (state.setup) {
      if (key.name === "escape" || (key.name === "char" && key.text === "q" && !key.ctrl && !key.alt)) {
        actions.quit?.();
        return true;
      }
      if (key.name === "char" && !key.ctrl && !key.alt) {
        if (key.text === "r") {
          actions.retrySetup?.();
          return true;
        }
        if (key.text === "R") {
          actions.reload?.();
          return true;
        }
        if (key.text === "i" && state.setup.kind === "missing_cli") {
          actions.installCli?.();
          return true;
        }
        if (key.text === "l" && state.setup.kind === "not_logged_in" && offersVercelLogin(state.setup)) {
          actions.vercelLogin?.();
          return true;
        }
      }
      return false;
    }

    // Global Ctrl shortcuts (work in Dashboard and Thread views)
    if (matchesShortcut(key, "ctrl+q")) {
      actions.quit?.();
      return true;
    }
    if (matchesShortcut(key, "ctrl+k")) {
      state.actionsOpen = true;
      return true;
    }
    if (matchesShortcut(key, "ctrl+b")) {
      actions.openNewTask?.(false);
      return true;
    }
    if (matchesShortcut(key, "ctrl+a")) {
      actions.openReply?.(false);
      return true;
    }
    if (matchesShortcut(key, "ctrl+u")) {
      actions.openUnblock?.();
      return true;
    }
    if (matchesShortcut(key, "ctrl+g")) {
      actions.openAssign?.();
      return true;
    }
    if (matchesShortcut(key, "ctrl+d")) {
      actions.openComplete?.();
      return true;
    }
    if (matchesShortcut(key, "ctrl+r")) {
      actions.refresh?.();
      return true;
    }
    if (matchesShortcut(key, "ctrl+l")) {
      actions.reload?.();
      return true;
    }
    if (matchesShortcut(key, "ctrl+t")) {
      actions.toggleTheme?.();
      return true;
    }
    if (matchesShortcut(key, "ctrl+y")) {
      actions.copyCurrentId?.(frame);
      return true;
    }
    if (matchesShortcut(key, "ctrl+o") && state.mode === "dashboard") {
      actions.openRex?.();
      return true;
    }

    // Thread view shortcuts (ScrollArea doesn't do typeahead, so plain keys are safe)
    if (state.mode === "thread") {
      if (key.name === "escape" || (key.name === "char" && key.text === "q" && !key.ctrl && !key.alt)) {
        state.mode = "dashboard";
        return true;
      }
      if (key.name === "char" && !key.ctrl && !key.alt) {
        if (key.text === "j") {
          state.thread.scroll = Math.min(state.thread.maxScroll, (state.thread.scroll || 0) + 1);
          return true;
        }
        if (key.text === "k") {
          state.thread.scroll = Math.max(0, (state.thread.scroll || 0) - 1);
          return true;
        }
        if (key.text === "v") {
          state.thread.raw = !state.thread.raw;
          return true;
        }
        if (key.text === "a") {
          actions.openReply?.(false);
          return true;
        }
        if (key.text === "u") {
          actions.openUnblock?.();
          return true;
        }
        if (key.text === "f") {
          actions.openAssign?.();
          return true;
        }
        if (key.text === "c") {
          actions.openComplete?.();
          return true;
        }
        if (key.text === "r") {
          actions.refresh?.();
          return true;
        }
        if (key.text === "R") {
          actions.reload?.();
          return true;
        }
        if (key.text === "t") {
          actions.toggleTheme?.();
          return true;
        }
        if (key.text === "y") {
          actions.copyCurrentId?.(frame);
          return true;
        }
      }
      return false;
    }

    // Dashboard shortcuts
    if (matchesShortcut(key, "ctrl+f") || (key.name === "char" && key.text === "/" && !key.ctrl && !key.alt)) {
      frame.focused = "search/field";
      return true;
    }
    if (key.name === "escape") {
      if (frame.focused === "search/field") {
        if (state.query) actions.setQuery?.("");
        frame.focused = "items/content";
        return true;
      }
      if (state.query) {
        actions.setQuery?.("");
        return true;
      }
      return false;
    }

    return false;
  }

  return { view, keys };
}
