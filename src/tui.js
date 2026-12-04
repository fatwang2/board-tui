// Terminal runtime for board-tui: alt screen, input/mouse parsing, live tail,
// inline thread viewer, composer modals, and optional Rex floating layer.
import { spawnSync } from "node:child_process";
import { BoardClient, findBinaryOnPath } from "./board-client.js";
import { classifyInstallFailure, manualInstallCommand, missingPackages, npmGlobalBin, runInstall } from "./cli-setup.js";
import { RELOAD_EXIT_CODE, writeHandoff } from "./reload.js";
import { blockIds, schemaRegistry } from "./blocks.js";
import {
  cells,
  offersVercelLogin,
  palette,
  renderDashboard,
  renderModalOverlay,
  renderSetupScreen,
  renderThreadScreen,
} from "./format.js";
import {
  TASK_FILTERS,
  VIEWS,
  applyTailEvent,
  collectItems,
  filterActivities,
  filterItems,
  itemState,
  itemTitle,
  recordActivity,
} from "./state.js";

const out = (text) => process.stdout.write(text);

// ---------------------------------------------------------------------------
// Terminal screen & input parser

function createScreen() {
  const { stdin, stdout } = process;
  let open = false;
  return {
    get width() { return stdout.columns || 120; },
    get height() { return stdout.rows || 32; },
    start() {
      open = true;
      out("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h");
      if (stdin.isTTY) stdin.setRawMode(true);
      stdin.resume();
    },
    draw(lines) {
      const w = stdout.columns || 120;
      const body = lines.map((line) => (cells(line) < w ? line + "\x1b[K" : line)).join("\r\n");
      out("\x1b[H" + body + "\x1b[J");
    },
    stop() {
      if (!open) return;
      open = false;
      out("\x1b[?1000l\x1b[?1006l\x1b[?25h\x1b[?1049l");
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
    },
  };
}

/** Detect terminal background brightness via OSC 11 (defaults to dark). */
function detectDark(timeoutMs = 150) {
  const { stdin } = process;
  if (!stdin.isTTY) return Promise.resolve(true);
  return new Promise((resolve) => {
    let reply = "";
    const done = (dark) => {
      clearTimeout(timer);
      stdin.off("data", listen);
      resolve(dark);
    };
    const listen = (data) => {
      reply += data.toString();
      const m = /\]11;rgb:([0-9a-f]+)\/([0-9a-f]+)\/([0-9a-f]+)/i.exec(reply);
      if (!m) return;
      const [r, g, b] = m.slice(1).map((h) => parseInt(h, 16) / (16 ** h.length - 1));
      done(0.2126 * r + 0.7152 * g + 0.0722 * b < 0.5);
    };
    const timer = setTimeout(() => done(true), timeoutMs);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", listen);
    out("\x1b]11;?\x1b\\");
  });
}

/** Parse raw terminal stdin chunk into structured key / click / text events. */
export function parseKeys(data) {
  const found = [];
  let rest = String(data);
  const named = [
    ["\x1b[A", "up"], ["\x1bOA", "up"],
    ["\x1b[B", "down"], ["\x1bOB", "down"],
    ["\x1b[C", "right"], ["\x1bOC", "right"],
    ["\x1b[D", "left"], ["\x1bOD", "left"],
    ["\x1b[Z", "shift-tab"],
    ["\x1b[5~", "pageup"], ["\x1b[6~", "pagedown"],
    ["\x1b[3~", "delete"],
    ["\t", "tab"],
    ["\r", "enter"], ["\n", "enter"],
    ["\x7f", "backspace"], ["\b", "backspace"],
    ["\x03", "interrupt"],
    ["\x15", "clear-line"], // Ctrl-U
  ];

  while (rest.length > 0) {
    const click = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(rest);
    if (click) {
      const btn = Number(click[1]);
      const x = Number(click[2]) - 1;
      const y = Number(click[3]) - 1;
      if (click[4] === "M" && btn === 0) found.push({ name: "click", x, y });
      else if (click[4] === "M" && btn === 64) found.push({ name: "up" });
      else if (click[4] === "M" && btn === 65) found.push({ name: "down" });
      rest = rest.slice(click[0].length);
      continue;
    }

    const hit = named.find(([seq]) => rest.startsWith(seq));
    if (hit) {
      found.push({ name: hit[1] });
      rest = rest.slice(hit[0].length);
      continue;
    }

    if (rest[0] === "\x1b") {
      const other = /^\x1b(\[[0-9;?<>]*[ -/]*[@-~]|\][^\x07\x1b]*(\x07|\x1b\\)|O.)/.exec(rest);
      if (other) {
        rest = rest.slice(other[0].length);
        continue;
      }
      found.push({ name: "escape" });
      rest = rest.slice(1);
      continue;
    }

    const ch = String.fromCodePoint(rest.codePointAt(0));
    if (ch >= " ") found.push({ name: "text", text: ch });
    rest = rest.slice(ch.length);
  }
  return found;
}

/** Delete last Unicode codepoint safely (handles CJK & emoji). */
function popCodePoint(str) {
  const chars = [...String(str || "")];
  chars.pop();
  return chars.join("");
}

/** Open thread in a Rex floating layer if running inside Rex. */
function openRexThreadLayer(id, bin, options) {
  const session = process.env.REX_SESSION;
  if (!session) return false;
  const cmd = [...bin, "thread", id];
  if (options.url) cmd.push("--url", options.url);
  if (options.scope) cmd.push("--scope", options.scope);
  if (options.name) cmd.push("--name", options.name);
  const request = {
    session_id: session,
    bounds: [0.14, 0.1, 0.72, 0.78],
    focus: true,
    layout: {
      block: {
        flavor: "com.superlogical.terminal.shell",
        label: `Board · ${id.slice(-8)}`,
        options: { command: cmd },
      },
    },
  };
  const result = spawnSync("rex", ["api", "call", "-s", session, "session.new_layer", "-"], {
    input: JSON.stringify(request),
    encoding: "utf8",
    timeout: 10_000,
  });
  return result.status === 0;
}

// ---------------------------------------------------------------------------
// Main Dashboard TUI

export async function runDashboard(options = {}) {
  const client = new BoardClient(options);
  const term = createScreen();
  let dark = options.theme === "light" ? false : options.theme === "dark" ? true : await detectDark();
  let colors = palette(dark);

  const initialView = options.view === "needs-you" ? "tasks" : (options.view || "tasks");
  const initialTaskFilter = options.view === "needs-you" ? "blocked" : (options.taskFilter || "all");

  const state = {
    whoami: null,
    channels: [],
    items: [],
    visible: [],
    activities: [],
    visibleActivities: [],
    channel: options.channel || null,
    view: initialView,
    taskFilter: initialTaskFilter,
    query: "",
    selected: 0,
    scroll: 0,
    loading: true,
    live: false,
    fetchedAt: Date.now(),
    now: Date.now(),
    notice: "",
    error: "",
    setup: null,
    regions: [],
    // Mode: "dashboard" | "thread"
    mode: "dashboard",
    thread: { id: null, data: null, loading: false, scroll: 0, maxScroll: 0, error: "", notice: "", raw: false },
    // The board's schemas by `name@version` (null until loaded, or when the CLI can't list them),
    // and the ones a thread had that weren't in it, already looked for again.
    schemas: null,
    schemasChecked: new Set(),
    // Active modal overlay (null when closed)
    modal: null,
  };

  let tailHandle = null;
  let noticeTimer = null;
  let closed = false;
  let exitCode = 0;
  let pendingReload = false;
  let lastClick = { idx: -1, at: 0 };

  function setNotice(msg, isError = false) {
    if (noticeTimer) clearTimeout(noticeTimer);
    if (state.mode === "thread") {
      state.thread.error = isError ? msg : "";
      state.thread.notice = isError ? "" : msg;
    } else {
      state.error = isError ? msg : "";
      state.notice = isError ? "" : msg;
    }
    if (msg) {
      noticeTimer = setTimeout(() => {
        state.notice = "";
        state.error = "";
        state.thread.notice = "";
        state.thread.error = "";
        draw();
      }, isError ? 6000 : 3500);
      noticeTimer.unref();
    }
  }

  function activeList() {
    return state.view === "activity" ? state.visibleActivities : state.visible;
  }

  function recomputeVisible(keepId = null) {
    const prevKey = state.view === "activity"
      ? (keepId || state.visibleActivities[state.selected]?.cursor || null)
      : (keepId || state.visible[state.selected]?.message?.id || null);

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

    const list = activeList();
    if (prevKey) {
      const idx = state.view === "activity"
        ? list.findIndex((a) => a.cursor === prevKey)
        : list.findIndex((it) => it.message.id === prevKey);
      if (idx >= 0) {
        state.selected = idx;
        return;
      }
    }
    state.selected = Math.max(0, Math.min(state.selected, Math.max(0, list.length - 1)));
  }

  function draw() {
    if (closed) return;
    state.now = Date.now();
    const W = term.width;
    const H = term.height;

    let lines;
    if (state.setup) {
      lines = renderSetupScreen(state.setup, W, H, colors);
      state.regions = [];
    } else if (state.mode === "thread") {
      const res = renderThreadScreen(state.thread.data, { ...state.thread, schemas: state.schemas }, W, H, colors);
      lines = res.lines;
      state.thread.maxScroll = res.maxScroll;
      state.regions = [];
    } else {
      const res = renderDashboard(state, W, H, colors);
      lines = res.lines;
      state.regions = res.regions;
      state.scroll = res.scroll;
    }

    if (state.modal) {
      lines = renderModalOverlay(lines, state.modal, W, H, colors);
    }

    term.draw(lines);
  }

  let installing = false;

  async function refresh(silent = false) {
    if (!silent) {
      state.loading = true;
      draw();
    }
    try {
      const data = await client.fetchAll();
      state.setup = null;
      state.whoami = data.whoami || state.whoami;
      state.channels = data.channels;
      state.items = collectItems(data.byChannel);
      if (data.schemas) {
        state.schemas = schemaRegistry(data.schemas);
        state.schemasChecked.clear();
      }
      state.fetchedAt = data.fetchedAt;
      state.loading = false;
      recomputeVisible();
      if (!tailHandle) startTail(50);
    } catch (err) {
      state.loading = false;
      if (err.setupKind && err.setupKind !== "error") {
        const { ok: _ok, ...setup } = err.setup || { kind: err.setupKind, message: err.message };
        state.setup = setup;
        if (err.setupKind === "missing_cli") state.setup.packages = missingPackages(client.env);
      } else {
        setNotice(err.message || "Failed to load board", true);
      }
    }
    draw();
  }

  /** Install the missing Board CLI packages with npm, in the foreground, then reconnect. */
  async function installCli() {
    if (installing) return;
    const packages = missingPackages(client.env);
    if (packages.length === 0 || client.reresolve()) {
      state.setup = null;
      refresh(false);
      return;
    }
    const npm = findBinaryOnPath("npm", client.env.PATH);
    if (!npm) {
      state.setup = { kind: "missing_cli", packages, install: { status: "failed", ...classifyInstallFailure({ error: { code: "ENOENT" } }) } };
      draw();
      return;
    }
    installing = true;
    term.stop();
    process.stdout.write(`\nInstalling the Board CLI: ${manualInstallCommand(packages)}\n\n`);
    const result = await runInstall({ npm, packages, env: client.env });
    let found = result.ok && client.reresolve();
    if (result.ok && !found) found = client.reresolve(npmGlobalBin(npm, client.env));
    installing = false;
    term.start();
    if (found) {
      state.setup = null;
      refresh(false);
      return;
    }
    const failure = result.ok
      ? { reason: "not_on_path", hint: "Installed, but npm's global bin folder isn't on PATH. Add it to PATH, then press r." }
      : classifyInstallFailure(result);
    state.setup = { kind: "missing_cli", packages, install: { status: "failed", ...failure } };
    draw();
  }

  /**
   * A schema registered after the board loaded isn't in `state.schemas` yet: list them again, once
   * per schema, before its blocks are marked "unknown schema" for good (as the Board's inspector does).
   */
  async function checkSchemas(threadData) {
    if (!state.schemas || !threadData?.message) return;
    const missing = blockIds([threadData.message, ...(threadData.replies || [])])
      .filter((id) => !state.schemas.has(id) && !state.schemasChecked.has(id));
    if (!missing.length) return;
    for (const id of missing) state.schemasChecked.add(id);
    try {
      state.schemas = schemaRegistry(await client.schemas());
      draw();
    } catch {
      // Keep what we have: the cards still show, only marked as unknown.
    }
  }

  async function openThread(id) {
    if (!id) return;
    state.mode = "thread";
    // Refreshing the open thread keeps it showing JSON or fields as it was.
    const raw = state.thread.id === id && state.thread.raw;
    state.thread = { id, data: null, loading: true, scroll: 0, maxScroll: 0, error: "", notice: "", raw };
    draw();
    try {
      const data = await client.readThread(id);
      if (state.thread.id === id) {
        state.thread.data = data;
        state.thread.loading = false;
        draw();
        checkSchemas(data);
      }
    } catch (err) {
      if (state.thread.id === id) {
        state.thread.loading = false;
        state.thread.error = err.message || "Failed to load thread";
        draw();
      }
    }
  }

  function startTail(last = 50) {
    if (tailHandle) tailHandle.stop();
    tailHandle = client.tail({ last });
    tailHandle.emitter.on("connected", () => {
      state.live = true;
      draw();
    });
    tailHandle.emitter.on("event", (event) => {
      state.activities = recordActivity(state.activities, event);
      const applied = applyTailEvent(state.items, state.channels, event);
      state.items = applied.items;
      state.channels = applied.channels;
      state.fetchedAt = Date.now();
      recomputeVisible();
      // If user is currently reading the touched thread, refresh it seamlessly
      if (state.mode === "thread" && applied.touchedId && applied.touchedId === state.thread.id) {
        client.readThread(state.thread.id).then((data) => {
          if (state.mode === "thread" && state.thread.id === applied.touchedId) {
            state.thread.data = data;
            draw();
            checkSchemas(data);
          }
        }).catch(() => {});
      }
      draw();
    });
    tailHandle.emitter.on("close", () => {
      state.live = false;
      draw();
      if (!closed) {
        setTimeout(() => { if (!closed) startTail(20); }, 5000).unref();
      }
    });
  }

  function currentItem() {
    if (state.mode === "thread" && state.thread.data?.message) {
      return {
        message: state.thread.data.message,
        replies: (state.thread.data.replies || []).length,
        last: (state.thread.data.replies || []).at(-1) || null,
      };
    }
    if (state.view === "activity") {
      const ev = state.visibleActivities[state.selected];
      if (!ev || !ev.rootId) return null;
      const found = state.items.find((it) => it.message.id === ev.rootId);
      if (found) return found;
      return {
        message: { id: ev.rootId, channel: ev.channel, text: ev.rootText || ev.summary, task: null },
        replies: 0,
        last: null,
      };
    }
    return state.visible[state.selected] || null;
  }

  // ---- Modals ----

  function openNewTaskModal(isPlainThread = false) {
    const defaultChannel = state.channel || state.channels.find((c) => c.endsWith("/work")) || state.channels[0] || "general";
    const fields = isPlainThread
      ? [
          { key: "channel", label: "Channel", value: defaultChannel, placeholder: "app/work" },
          { key: "text", label: "Message", value: "", placeholder: "Write message…" },
          { key: "labels", label: "Labels (optional)", value: "", placeholder: "area=web priority=p1" },
        ]
      : [
          { key: "channel", label: "Channel", value: defaultChannel, placeholder: "app/work" },
          { key: "text", label: "Task brief", value: "", placeholder: "What to do, paths owned, done when…" },
          { key: "forProfile", label: "For agent (optional)", value: "", placeholder: "claude / codex / blank = pool" },
          { key: "labels", label: "Labels (optional)", value: "", placeholder: "area=web role=worker" },
        ];
    state.modal = {
      kind: isPlainThread ? "new-thread" : "new-task",
      title: isPlainThread ? "New Thread" : "New Task",
      subtitle: isPlainThread ? "Post a normal discussion thread" : "Create a task in the queue (posts as you)",
      fields,
      focus: 1, // jump straight to brief/message since channel is prefilled
      error: "",
    };
    draw();
  }

  function openReplyModal(andUnblock = false) {
    const item = currentItem();
    if (!item) return;
    state.modal = {
      kind: andUnblock ? "unblock" : "reply",
      targetId: item.message.id,
      title: andUnblock ? "Approve & Unblock" : "Reply to Thread",
      subtitle: `${item.message.channel} · ${itemTitle(item).slice(0, 60)}`,
      fields: [
        {
          key: "text",
          label: andUnblock ? "Answer (leave blank to just unblock)" : "Reply",
          value: "",
          placeholder: andUnblock ? "Approved, go ahead with option A." : "Write your reply…",
        },
      ],
      focus: 0,
      error: "",
    };
    draw();
  }

  function openAssignModal() {
    const item = currentItem();
    if (!item || !item.message.task) {
      setNotice("Only tasks can be assigned with `for`.", true);
      draw();
      return;
    }
    state.modal = {
      kind: "assign",
      targetId: item.message.id,
      title: "Assign Task (for)",
      subtitle: "Name a profile (e.g. claude, codex) or leave blank to return to open pool",
      fields: [
        {
          key: "forProfile",
          label: "For profile",
          value: item.message.task.for || "",
          placeholder: "claude / codex / (blank = pool)",
        },
      ],
      focus: 0,
      error: "",
    };
    draw();
  }

  function openCompleteModal() {
    const item = currentItem();
    if (!item || !item.message.task) {
      setNotice("Only tasks can be completed.", true);
      draw();
      return;
    }
    state.modal = {
      kind: "complete",
      targetId: item.message.id,
      title: "Complete Task",
      subtitle: itemTitle(item).slice(0, 70),
      fields: [
        { key: "result", label: "Result summary (optional)", value: "", placeholder: "Done, verified." },
      ],
      focus: 0,
      error: "",
    };
    draw();
  }

  function openSearchModal() {
    state.modal = {
      kind: "search",
      title: "Filter Board",
      subtitle: "Matches channel, text, labels, state, or agent name",
      fields: [
        { key: "query", label: "Search", value: state.query, placeholder: "Type keyword, leave blank to clear" },
      ],
      focus: 0,
      error: "",
    };
    draw();
  }

  async function submitModal() {
    const m = state.modal;
    if (!m) return;
    const vals = Object.fromEntries(m.fields.map((f) => [f.key, f.value.trim()]));

    if (m.kind === "search") {
      state.query = vals.query || "";
      state.modal = null;
      recomputeVisible();
      draw();
      return;
    }

    if (m.kind === "new-task" || m.kind === "new-thread") {
      if (!vals.channel) { m.error = "Channel is required."; draw(); return; }
      if (!vals.text) { m.error = "Text is required."; draw(); return; }
      const labels = (vals.labels || "").split(/\s+/).filter((p) => p.includes("="));
      state.modal = null;
      setNotice(m.kind === "new-task" ? "Creating task…" : "Posting thread…");
      draw();
      try {
        if (m.kind === "new-task") {
          await client.createTask({
            channel: vals.channel,
            text: vals.text,
            forProfile: vals.forProfile || "",
            labels,
          });
          setNotice(`Created task in ${vals.channel}`);
        } else {
          await client.postThread({ channel: vals.channel, text: vals.text, labels });
          setNotice(`Posted thread in ${vals.channel}`);
        }
        await refresh(true);
      } catch (err) {
        setNotice(err.message, true);
        draw();
      }
      return;
    }

    if (m.kind === "reply") {
      if (!vals.text) { m.error = "Reply cannot be empty."; draw(); return; }
      const targetId = m.targetId;
      state.modal = null;
      setNotice("Sending reply…");
      draw();
      try {
        await client.reply(targetId, vals.text);
        setNotice("Reply posted");
        if (state.mode === "thread") await openThread(targetId);
        else await refresh(true);
      } catch (err) {
        setNotice(err.message, true);
        draw();
      }
      return;
    }

    if (m.kind === "unblock") {
      const targetId = m.targetId;
      state.modal = null;
      setNotice("Replying & unblocking…");
      draw();
      try {
        await client.replyAndUnblock(targetId, vals.text || "");
        setNotice("Unblocked task");
        if (state.mode === "thread") await openThread(targetId);
        else await refresh(true);
      } catch (err) {
        setNotice(err.message, true);
        draw();
      }
      return;
    }

    if (m.kind === "assign") {
      const targetId = m.targetId;
      state.modal = null;
      setNotice("Updating assignment…");
      draw();
      try {
        await client.assign(targetId, vals.forProfile || "");
        setNotice(vals.forProfile ? `Assigned to ${vals.forProfile}` : "Returned to open pool");
        if (state.mode === "thread") await openThread(targetId);
        else await refresh(true);
      } catch (err) {
        setNotice(err.message, true);
        draw();
      }
      return;
    }

    if (m.kind === "complete") {
      const targetId = m.targetId;
      state.modal = null;
      setNotice("Completing task…");
      draw();
      try {
        await client.complete(targetId, vals.result || "");
        setNotice("Task completed");
        if (state.mode === "thread") await openThread(targetId);
        else await refresh(true);
      } catch (err) {
        setNotice(err.hint ? `${err.message} ${err.hint}` : err.message, true);
        draw();
      }
    }
  }

  function handleModalKey(key) {
    const m = state.modal;
    if (!m) return;
    const field = m.fields[m.focus];
    m.error = "";

    if (key.name === "escape") {
      state.modal = null;
      if (pendingReload) {
        pendingReload = false;
        requestReload();
        return;
      }
      draw();
      return;
    }
    if (key.name === "tab" || key.name === "down") {
      m.focus = (m.focus + 1) % m.fields.length;
      draw();
      return;
    }
    if (key.name === "shift-tab" || key.name === "up") {
      m.focus = (m.focus - 1 + m.fields.length) % m.fields.length;
      draw();
      return;
    }
    if (key.name === "enter") {
      submitModal().then(() => {
        if (pendingReload && !state.modal && !closed) {
          pendingReload = false;
          requestReload();
        }
      });
      return;
    }
    if (key.name === "backspace") {
      field.value = popCodePoint(field.value);
      draw();
      return;
    }
    if (key.name === "clear-line") {
      field.value = "";
      draw();
      return;
    }
    if (key.name === "text") {
      field.value += key.text;
      draw();
    }
  }

  function switchChannel(delta) {
    const list = [null, ...state.channels];
    const idx = list.indexOf(state.channel);
    const next = list[(idx + delta + list.length) % list.length];
    state.channel = next;
    state.selected = 0;
    state.scroll = 0;
    recomputeVisible();
    draw();
  }

  function cycleTaskFilter() {
    if (state.view !== "tasks") {
      state.view = "tasks";
      state.taskFilter = "open";
    } else {
      const idx = TASK_FILTERS.findIndex((f) => f.id === state.taskFilter);
      state.taskFilter = TASK_FILTERS[(idx + 1) % TASK_FILTERS.length].id;
    }
    state.selected = 0;
    state.scroll = 0;
    recomputeVisible();
    draw();
  }

  function toggleTheme() {
    dark = !dark;
    colors = palette(dark);
    draw();
  }

  function shutdown(code = 0) {
    if (closed) return;
    closed = true;
    exitCode = code;
    if (tailHandle) tailHandle.stop();
    if (noticeTimer) clearTimeout(noticeTimer);
    clearInterval(clockTimer);
    process.off("SIGUSR2", onReloadSignal);
    process.stdout.off("resize", onResize);
    process.stdin.off("data", onData);
    term.stop();
  }

  function requestReload() {
    if (state.modal) {
      pendingReload = true;
      setNotice("Update ready — will reload once modal closes");
      draw();
      return;
    }
    writeHandoff(process.env.BOARD_TUI_HANDOFF, {
      channel: state.channel,
      view: state.view,
      taskFilter: state.taskFilter,
      theme: dark ? "dark" : "light",
    });
    shutdown(RELOAD_EXIT_CODE);
  }

  const onReloadSignal = () => requestReload();

  function handleKey(key) {
    if (key.name === "interrupt") {
      shutdown();
      return;
    }

    if (state.modal) {
      handleModalKey(key);
      return;
    }

    // ---- Setup / onboarding screen keys ----
    if (state.setup) {
      if (key.name === "escape" || (key.name === "text" && key.text === "q")) {
        shutdown();
        return;
      }
      if (key.name === "text" && key.text === "r") {
        state.setup = null;
        refresh(false);
        return;
      }
      if (key.name === "text" && key.text === "R") {
        requestReload();
        return;
      }
      if (key.name === "text" && key.text === "i" && state.setup.kind === "missing_cli") {
        installCli();
        return;
      }
      if (key.name === "text" && key.text === "l" && state.setup.kind === "not_logged_in" && offersVercelLogin(state.setup)) {
        const vercel = client.vercelBin();
        if (vercel) {
          term.stop();
          spawnSync(vercel, ["login"], { stdio: "inherit", env: client.env });
          term.start();
          state.setup = null;
          refresh(false);
        }
        return;
      }
      return;
    }

    // ---- Thread view keys ----
    if (state.mode === "thread") {
      if (key.name === "escape" || (key.name === "text" && key.text === "q")) {
        state.mode = "dashboard";
        draw();
        return;
      }
      if (key.name === "up" || (key.name === "text" && key.text === "k")) {
        state.thread.scroll = Math.max(0, state.thread.scroll - 1);
        draw();
        return;
      }
      if (key.name === "down" || (key.name === "text" && key.text === "j")) {
        state.thread.scroll = Math.min(state.thread.maxScroll, state.thread.scroll + 1);
        draw();
        return;
      }
      if (key.name === "pageup") {
        state.thread.scroll = Math.max(0, state.thread.scroll - 10);
        draw();
        return;
      }
      if (key.name === "pagedown") {
        state.thread.scroll = Math.min(state.thread.maxScroll, state.thread.scroll + 10);
        draw();
        return;
      }
      if (key.name === "text") {
        if (key.text === "a") openReplyModal(false);
        else if (key.text === "u") openReplyModal(true);
        else if (key.text === "f") openAssignModal();
        else if (key.text === "c") openCompleteModal();
        else if (key.text === "r") openThread(state.thread.id);
        else if (key.text === "R") requestReload();
        else if (key.text === "t") toggleTheme();
        else if (key.text === "v") {
          state.thread.raw = !state.thread.raw;
          draw();
        }
      }
      return;
    }

    // ---- Dashboard keys ----
    if (key.name === "click") {
      const hit = state.regions.find((r) => r.y === key.y && key.x >= r.x1 && key.x <= r.x2);
      if (!hit) return;
      if (hit.kind === "channel") {
        state.channel = hit.value;
        state.selected = 0;
        recomputeVisible();
        draw();
      } else if (hit.kind === "view") {
        state.view = hit.value;
        state.selected = 0;
        state.scroll = 0;
        recomputeVisible();
        draw();
      } else if (hit.kind === "task-filter") {
        cycleTaskFilter();
      } else if (hit.kind === "theme") {
        toggleTheme();
      } else if (hit.kind === "row") {
        const now = Date.now();
        if (state.selected === hit.value && now - lastClick.at < 600 && lastClick.idx === hit.value) {
          const item = currentItem();
          if (item) openThread(item.message.id);
        } else {
          state.selected = hit.value;
          lastClick = { idx: hit.value, at: now };
          draw();
        }
      }
      return;
    }

    if (key.name === "escape") {
      if (state.query) {
        state.query = "";
        recomputeVisible();
        draw();
      }
      return;
    }
    if (key.name === "up" || (key.name === "text" && key.text === "k")) {
      if (activeList().length > 0) {
        state.selected = Math.max(0, state.selected - 1);
        draw();
      }
      return;
    }
    if (key.name === "down" || (key.name === "text" && key.text === "j")) {
      const len = activeList().length;
      if (len > 0) {
        state.selected = Math.min(len - 1, state.selected + 1);
        draw();
      }
      return;
    }
    if (key.name === "pageup") {
      state.selected = Math.max(0, state.selected - 10);
      draw();
      return;
    }
    if (key.name === "pagedown") {
      state.selected = Math.min(Math.max(0, activeList().length - 1), state.selected + 10);
      draw();
      return;
    }
    if (key.name === "tab") { switchChannel(1); return; }
    if (key.name === "shift-tab") { switchChannel(-1); return; }
    if (key.name === "enter") {
      const item = currentItem();
      if (item) openThread(item.message.id);
      return;
    }

    if (key.name === "text") {
      const ch = key.text;
      if (ch === "q") { shutdown(); return; }
      if (ch === "r") { refresh(false); return; }
      if (ch === "R") { requestReload(); return; }
      if (ch === "t") { toggleTheme(); return; }
      if (ch === "s") { cycleTaskFilter(); return; }
      if (ch === "/") { openSearchModal(); return; }
      if (ch === "n") { openNewTaskModal(false); return; }
      if (ch === "N") { openNewTaskModal(true); return; }
      if (ch === "a") { openReplyModal(false); return; }
      if (ch === "u") {
        const item = currentItem();
        if (item && itemState(item) === "blocked") openReplyModal(true);
        else { setNotice("Selected item is not blocked.", true); draw(); }
        return;
      }
      if (ch === "f") { openAssignModal(); return; }
      if (ch === "c") { openCompleteModal(); return; }
      if (ch === "o") {
        const item = currentItem();
        if (item && options.selfBin) {
          const opened = openRexThreadLayer(item.message.id, options.selfBin, options);
          if (!opened) openThread(item.message.id);
        }
        return;
      }
      if (ch >= "1" && ch <= "3") {
        const view = VIEWS[Number(ch) - 1];
        if (view) {
          state.view = view.id;
          state.selected = 0;
          state.scroll = 0;
          recomputeVisible();
          draw();
        }
      }
    }
  }

  const onResize = () => draw();
  const onData = (buf) => {
    for (const key of parseKeys(buf.toString("utf8"))) {
      handleKey(key);
      if (closed) break;
    }
  };

  term.start();
  process.on("SIGUSR2", onReloadSignal);
  process.stdout.on("resize", onResize);
  process.stdin.on("data", onData);
  const clockTimer = setInterval(() => draw(), 15_000);
  clockTimer.unref();

  draw();
  if (options.initialAction === "new-task") {
    refresh(true).then(() => {
      if (!closed && !state.modal && !state.setup) openNewTaskModal(false);
    });
  } else {
    refresh(false);
  }

  await new Promise((resolve) => {
    const check = setInterval(() => {
      if (closed) {
        clearInterval(check);
        resolve();
      }
    }, 100);
  });
  return exitCode;
}

// ---------------------------------------------------------------------------
// Standalone Thread Layer (invoked by `board-tui thread <id>`)

export async function runThreadLayer(id, options = {}) {
  const client = new BoardClient(options);
  const term = createScreen();
  let dark = await detectDark();
  let colors = palette(dark);
  const ui = { loading: true, scroll: 0, maxScroll: 0, error: "", notice: "", raw: false, schemas: null };
  let threadData = null;
  let closed = false;

  const draw = () => {
    if (closed) return;
    const res = renderThreadScreen(threadData, ui, term.width, term.height, colors);
    ui.maxScroll = res.maxScroll;
    term.draw(res.lines);
  };

  const load = async () => {
    ui.loading = true;
    draw();
    try {
      const [data, schemas] = await Promise.all([client.readThread(id), client.schemas().catch(() => null)]);
      threadData = data;
      if (schemas) ui.schemas = schemaRegistry(schemas);
      ui.loading = false;
      ui.error = "";
    } catch (err) {
      ui.loading = false;
      ui.error = err.message || "Failed to load thread";
    }
    draw();
  };

  const stop = () => {
    if (closed) return;
    closed = true;
    process.stdout.off("resize", draw);
    process.stdin.off("data", onData);
    term.stop();
  };

  const onData = (buf) => {
    for (const key of parseKeys(buf.toString("utf8"))) {
      if (key.name === "interrupt" || key.name === "escape" || (key.name === "text" && key.text === "q")) {
        stop();
        return;
      }
      if (key.name === "up" || (key.name === "text" && key.text === "k")) {
        ui.scroll = Math.max(0, ui.scroll - 1);
        draw();
      } else if (key.name === "down" || (key.name === "text" && key.text === "j")) {
        ui.scroll = Math.min(ui.maxScroll, ui.scroll + 1);
        draw();
      } else if (key.name === "text" && key.text === "r") {
        load();
      } else if (key.name === "text" && key.text === "v") {
        ui.raw = !ui.raw;
        draw();
      } else if (key.name === "text" && key.text === "t") {
        dark = !dark;
        colors = palette(dark);
        draw();
      }
    }
  };

  term.start();
  process.stdout.on("resize", draw);
  process.stdin.on("data", onData);
  await load();

  await new Promise((resolve) => {
    const t = setInterval(() => {
      if (closed) { clearInterval(t); resolve(); }
    }, 100);
  });
}
