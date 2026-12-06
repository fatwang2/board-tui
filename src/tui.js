// Terminal runtime for board-tui built on vercel-labs/tui (`runApp` + `tui/agent`).
// Manages BoardClient data, live `vb tail` streaming, restartable foreground CLI
// install/login flows, hot-reload handoff, Rex floating layers, and MCP server exposure.
import { spawnSync } from "node:child_process";
import { matchesShortcut, runApp } from "tui";
import { agentServer } from "tui/agent";
import { blockIds, schemaRegistry } from "./blocks.js";
import { BoardClient, findBinaryOnPath } from "./board-client.js";
import { classifyInstallFailure, manualInstallCommand, missingPackages, npmGlobalBin, runInstall } from "./cli-setup.js";
import { RELOAD_EXIT_CODE, writeHandoff } from "./reload.js";
import {
  applyTailEvent,
  collectItems,
  filterActivities,
  filterItems,
  itemState,
  itemTitle,
  recordActivity,
} from "./state.js";
import {
  THEME_MODES,
  createBoardView,
  drawThreadScreen,
  nextThemeMode,
  offersVercelLogin,
  resolveTheme,
} from "./views.js";

const MCP_NAME = "board-tui";

/** Start the stdio MCP server for an active `board-tui` terminal instance (`board-tui mcp`). */
export function serveBoardMcp() {
  const server = agentServer({ name: MCP_NAME });
  return server.serve();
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

/** Initial reactive state object for the dashboard controller. */
export function createBoardState(options = {}) {
  const initialView = options.view === "needs-you" ? "tasks" : (options.view || "tasks");
  const initialTaskFilter = options.view === "needs-you" ? "blocked" : (options.taskFilter || "all");
  const themeMode = THEME_MODES.includes(options.theme) ? options.theme : "auto";
  return {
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
    selectedKey: "",
    themeMode,
    loading: true,
    live: false,
    fetchedAt: Date.now(),
    now: Date.now(),
    notice: "",
    error: "",
    setup: null,
    mode: "dashboard",
    thread: { id: null, data: null, loading: false, scroll: 0, maxScroll: 0, error: "", notice: "", raw: false },
    schemas: null,
    schemasChecked: new Set(),
    actionsOpen: false,
    modal: null,
  };
}

// ---------------------------------------------------------------------------
// Main Dashboard TUI

export async function runDashboard(options = {}) {
  const client = new BoardClient(options);
  const state = createBoardState(options);

  let app = null;
  let tailHandle = null;
  let noticeTimer = null;
  let closed = false;
  let exitCode = 0;
  let pendingReload = false;
  let pendingShellTask = null; // "install" | "login" | null

  const redraw = () => {
    if (!closed && app) app.redraw();
  };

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
        redraw();
      }, isError ? 6000 : 3500);
      noticeTimer.unref();
    }
  }

  function recomputeVisible(keepKey = null) {
    const prevKey = keepKey || state.selectedKey || "";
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

    if (state.view === "activity") {
      const keys = state.visibleActivities.map((ev, idx) => ev.cursor || `${ev.rootId || "ev"}:${idx}`);
      state.selectedKey = keys.includes(prevKey) ? prevKey : (keys[0] ?? "");
    } else {
      const keys = state.visible.map((it) => it.message.id);
      state.selectedKey = keys.includes(prevKey) ? prevKey : (keys[0] ?? "");
    }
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
      const ev = state.visibleActivities.find(
        (a, idx) => (a.cursor || `${a.rootId || "ev"}:${idx}`) === state.selectedKey,
      ) || state.visibleActivities[0];
      if (!ev || !ev.rootId) return null;
      const found = state.items.find((it) => it.message.id === ev.rootId);
      if (found) return found;
      return {
        message: { id: ev.rootId, channel: ev.channel, text: ev.rootText || ev.summary, task: null },
        replies: 0,
        last: null,
      };
    }
    return state.visible.find((it) => it.message.id === state.selectedKey) || state.visible[0] || null;
  }

  async function refresh(silent = false) {
    if (!silent) {
      state.loading = true;
      redraw();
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
    redraw();
  }

  async function checkSchemas(threadData) {
    if (!state.schemas || !threadData?.message) return;
    const missing = blockIds([threadData.message, ...(threadData.replies || [])])
      .filter((id) => !state.schemas.has(id) && !state.schemasChecked.has(id));
    if (!missing.length) return;
    for (const id of missing) state.schemasChecked.add(id);
    try {
      state.schemas = schemaRegistry(await client.schemas());
      redraw();
    } catch {
      // Keep what we have: the cards still show, marked as unknown.
    }
  }

  async function openThread(id) {
    if (!id) return;
    state.mode = "thread";
    const raw = state.thread.id === id && state.thread.raw;
    state.thread = { id, data: null, loading: true, scroll: 0, maxScroll: 0, error: "", notice: "", raw };
    redraw();
    try {
      const data = await client.readThread(id);
      if (state.thread.id === id) {
        state.thread.data = data;
        state.thread.loading = false;
        redraw();
        checkSchemas(data);
      }
    } catch (err) {
      if (state.thread.id === id) {
        state.thread.loading = false;
        state.thread.error = err.message || "Failed to load thread";
        redraw();
      }
    }
  }

  function startTail(last = 50) {
    if (tailHandle) tailHandle.stop();
    tailHandle = client.tail({ last });
    tailHandle.emitter.on("connected", () => {
      state.live = true;
      redraw();
    });
    tailHandle.emitter.on("event", (event) => {
      state.activities = recordActivity(state.activities, event);
      const applied = applyTailEvent(state.items, state.channels, event);
      state.items = applied.items;
      state.channels = applied.channels;
      state.fetchedAt = Date.now();
      recomputeVisible();
      if (state.mode === "thread" && applied.touchedId && applied.touchedId === state.thread.id) {
        client.readThread(state.thread.id).then((data) => {
          if (state.mode === "thread" && state.thread.id === applied.touchedId) {
            state.thread.data = data;
            redraw();
            checkSchemas(data);
          }
        }).catch(() => {});
      }
      redraw();
    });
    tailHandle.emitter.on("close", () => {
      state.live = false;
      redraw();
      if (!closed) {
        setTimeout(() => { if (!closed) startTail(20); }, 5000).unref();
      }
    });
  }

  // ---- Modals ----

  function openNewTaskModal(isPlainThread = false) {
    const defaultChannel = state.channel || state.channels.find((c) => c.endsWith("/work")) || state.channels[0] || "general";
    // Put brief/message first so opening the dialog focuses the main text area immediately.
    const fields = isPlainThread
      ? [
          { key: "text", label: "Message", value: "", placeholder: "Write message…", multiline: true },
          { key: "channel", label: "Channel", value: defaultChannel, placeholder: "app/work" },
          { key: "labels", label: "Labels (optional)", value: "", placeholder: "area=web priority=p1" },
        ]
      : [
          { key: "text", label: "Task brief", value: "", placeholder: "What to do, paths owned, done when…", multiline: true },
          { key: "channel", label: "Channel", value: defaultChannel, placeholder: "app/work" },
          { key: "forProfile", label: "For agent (optional)", value: "", placeholder: "claude / codex / blank = pool" },
          { key: "labels", label: "Labels (optional)", value: "", placeholder: "area=web role=worker" },
        ];
    state.modal = {
      kind: isPlainThread ? "new-thread" : "new-task",
      title: isPlainThread ? "New Thread" : "New Task",
      subtitle: isPlainThread ? "Post a normal discussion thread" : "Create a task in the queue (posts as you)",
      fields,
      error: "",
    };
    redraw();
  }

  function openReplyModal(andUnblock = false) {
    const item = currentItem();
    if (!item) return;
    if (andUnblock && itemState(item) !== "blocked") {
      setNotice("Selected item is not blocked.", true);
      redraw();
      return;
    }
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
          multiline: true,
        },
      ],
      error: "",
    };
    redraw();
  }

  function openAssignModal() {
    const item = currentItem();
    if (!item || !item.message.task) {
      setNotice("Only tasks can be assigned with `for`.", true);
      redraw();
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
      error: "",
    };
    redraw();
  }

  function openCompleteModal() {
    const item = currentItem();
    if (!item || !item.message.task) {
      setNotice("Only tasks can be completed.", true);
      redraw();
      return;
    }
    state.modal = {
      kind: "complete",
      targetId: item.message.id,
      title: "Complete Task",
      subtitle: itemTitle(item).slice(0, 70),
      fields: [
        { key: "result", label: "Result summary (optional)", value: "", placeholder: "Done, verified.", multiline: true },
      ],
      error: "",
    };
    redraw();
  }

  function maybeReloadAfterModal() {
    if (pendingReload && !state.modal && !closed) {
      pendingReload = false;
      requestReload();
    }
  }

  async function submitModal() {
    const m = state.modal;
    if (!m) return;
    const vals = Object.fromEntries(m.fields.map((f) => [f.key, f.value.trim()]));

    if (m.kind === "new-task" || m.kind === "new-thread") {
      if (!vals.channel) { m.error = "Channel is required."; redraw(); return; }
      if (!vals.text) { m.error = "Text is required."; redraw(); return; }
      const labels = (vals.labels || "").split(/\s+/).filter((p) => p.includes("="));
      state.modal = null;
      setNotice(m.kind === "new-task" ? "Creating task…" : "Posting thread…");
      redraw();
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
        redraw();
      }
      maybeReloadAfterModal();
      return;
    }

    if (m.kind === "reply") {
      if (!vals.text) { m.error = "Reply cannot be empty."; redraw(); return; }
      const targetId = m.targetId;
      state.modal = null;
      setNotice("Sending reply…");
      redraw();
      try {
        await client.reply(targetId, vals.text);
        setNotice("Reply posted");
        if (state.mode === "thread") await openThread(targetId);
        else await refresh(true);
      } catch (err) {
        setNotice(err.message, true);
        redraw();
      }
      maybeReloadAfterModal();
      return;
    }

    if (m.kind === "unblock") {
      const targetId = m.targetId;
      state.modal = null;
      setNotice("Replying & unblocking…");
      redraw();
      try {
        await client.replyAndUnblock(targetId, vals.text || "");
        setNotice("Unblocked task");
        if (state.mode === "thread") await openThread(targetId);
        else await refresh(true);
      } catch (err) {
        setNotice(err.message, true);
        redraw();
      }
      maybeReloadAfterModal();
      return;
    }

    if (m.kind === "assign") {
      const targetId = m.targetId;
      state.modal = null;
      setNotice("Updating assignment…");
      redraw();
      try {
        await client.assign(targetId, vals.forProfile || "");
        setNotice(vals.forProfile ? `Assigned to ${vals.forProfile}` : "Returned to open pool");
        if (state.mode === "thread") await openThread(targetId);
        else await refresh(true);
      } catch (err) {
        setNotice(err.message, true);
        redraw();
      }
      maybeReloadAfterModal();
      return;
    }

    if (m.kind === "complete") {
      const targetId = m.targetId;
      state.modal = null;
      setNotice("Completing task…");
      redraw();
      try {
        await client.complete(targetId, vals.result || "");
        setNotice("Task completed");
        if (state.mode === "thread") await openThread(targetId);
        else await refresh(true);
      } catch (err) {
        setNotice(err.hint ? `${err.message} ${err.hint}` : err.message, true);
        redraw();
      }
      maybeReloadAfterModal();
    }
  }

  function shutdown(code = 0) {
    if (closed) return;
    closed = true;
    exitCode = code;
    app?.stop();
  }

  function requestReload() {
    if (state.modal) {
      pendingReload = true;
      setNotice("Update ready — will reload once modal closes");
      redraw();
      return;
    }
    writeHandoff(process.env.BOARD_TUI_HANDOFF, {
      channel: state.channel,
      view: state.view,
      taskFilter: state.taskFilter,
      theme: state.themeMode,
    });
    shutdown(RELOAD_EXIT_CODE);
  }

  function copyCurrentId(frame) {
    const item = currentItem();
    if (!item?.message?.id) return;
    frame?.copy(item.message.id);
    setNotice(`Copied ${item.message.id}`);
    redraw();
  }

  function openRexOrInline() {
    const item = currentItem();
    if (!item) return;
    if (options.selfBin && openRexThreadLayer(item.message.id, options.selfBin, options)) {
      setNotice("Opened thread in Rex layer");
      redraw();
      return;
    }
    openThread(item.message.id);
  }

  const actions = {
    currentItem,
    canOpenRex: () => Boolean(process.env.REX_SESSION && options.selfBin),
    setChannel: (channel) => {
      state.channel = channel;
      recomputeVisible();
      redraw();
    },
    setView: (viewId) => {
      state.view = viewId;
      recomputeVisible();
      redraw();
    },
    setTaskFilter: (tf) => {
      state.taskFilter = tf;
      recomputeVisible();
      redraw();
    },
    setQuery: (q) => {
      state.query = q;
      recomputeVisible();
      redraw();
    },
    openRow: () => {
      const item = currentItem();
      if (item) openThread(item.message.id);
    },
    openNewTask: (plain = false) => openNewTaskModal(plain),
    openReply: (andUnblock = false) => openReplyModal(andUnblock),
    openUnblock: () => openReplyModal(true),
    openAssign: () => openAssignModal(),
    openComplete: () => openCompleteModal(),
    openRex: () => openRexOrInline(),
    copyCurrentId: (frame) => copyCurrentId(frame),
    toggleTheme: () => {
      state.themeMode = nextThemeMode(state.themeMode);
      setNotice(`Theme: ${state.themeMode}`);
      redraw();
    },
    refresh: () => {
      if (state.mode === "thread" && state.thread.id) openThread(state.thread.id);
      else refresh(false);
    },
    reload: () => requestReload(),
    quit: () => shutdown(0),
    closeModal: () => {
      state.modal = null;
      redraw();
      maybeReloadAfterModal();
    },
    submitModal: () => {
      void submitModal();
    },
    retrySetup: () => {
      state.setup = null;
      refresh(false);
    },
    installCli: () => {
      if (pendingShellTask) return;
      pendingShellTask = "install";
      app?.stop();
    },
    vercelLogin: () => {
      if (pendingShellTask) return;
      pendingShellTask = "login";
      app?.stop();
    },
    runAction: (id, frame) => {
      switch (id) {
        case "new-task": openNewTaskModal(false); break;
        case "new-thread": openNewTaskModal(true); break;
        case "reply": openReplyModal(false); break;
        case "unblock": openReplyModal(true); break;
        case "assign": openAssignModal(); break;
        case "complete": openCompleteModal(); break;
        case "open-rex": openRexOrInline(); break;
        case "copy-id": copyCurrentId(frame); break;
        case "toggle-raw":
          state.thread.raw = !state.thread.raw;
          redraw();
          break;
        case "theme": actions.toggleTheme(); break;
        case "refresh": actions.refresh(); break;
        case "reload": requestReload(); break;
        case "quit": shutdown(0); break;
      }
    },
  };

  const { view, keys } = createBoardView(state, actions);

  async function runForegroundInstall() {
    const packages = missingPackages(client.env);
    if (packages.length === 0 || client.reresolve()) {
      state.setup = null;
      void refresh(false);
      return;
    }
    const npm = findBinaryOnPath("npm", client.env.PATH);
    if (!npm) {
      state.setup = {
        kind: "missing_cli",
        packages,
        install: { status: "failed", ...classifyInstallFailure({ error: { code: "ENOENT" } }) },
      };
      return;
    }
    process.stdout.write(`\nInstalling the Board CLI: ${manualInstallCommand(packages)}\n\n`);
    const result = await runInstall({ npm, packages, env: client.env });
    let found = result.ok && client.reresolve();
    if (result.ok && !found) found = client.reresolve(npmGlobalBin(npm, client.env));
    if (found) {
      state.setup = null;
      void refresh(false);
      return;
    }
    const failure = result.ok
      ? { reason: "not_on_path", hint: "Installed, but npm's global bin folder isn't on PATH. Add it to PATH, then press r." }
      : classifyInstallFailure(result);
    state.setup = { kind: "missing_cli", packages, install: { status: "failed", ...failure } };
  }

  function runForegroundLogin() {
    const vercel = client.vercelBin();
    if (!vercel) return;
    spawnSync(vercel, ["login"], { stdio: "inherit", env: client.env });
    state.setup = null;
    void refresh(false);
  }

  const onReloadSignal = () => requestReload();
  process.on("SIGUSR2", onReloadSignal);
  const clockTimer = setInterval(() => redraw(), 15_000);
  clockTimer.unref();

  // Kick off initial data fetch immediately.
  if (options.initialAction === "new-task") {
    refresh(true).then(() => {
      if (!closed && !state.modal && !state.setup) openNewTaskModal(false);
    });
  } else {
    void refresh(false);
  }

  const mcpAgent = options.mcp === false ? undefined : agentServer({ name: MCP_NAME });

  try {
    while (!closed) {
      app = runApp({
        view,
        keys,
        mouse: true,
        theme: resolveTheme(state.themeMode),
        agent: mcpAgent,
      });
      const code = await app.done();
      app = null;

      if (pendingShellTask) {
        const task = pendingShellTask;
        pendingShellTask = null;
        if (task === "install") await runForegroundInstall();
        else if (task === "login") runForegroundLogin();
        continue;
      }

      if (!closed) {
        closed = true;
        exitCode = code === 130 ? 0 : code;
      }
    }
  } finally {
    if (tailHandle) tailHandle.stop();
    if (noticeTimer) clearTimeout(noticeTimer);
    clearInterval(clockTimer);
    process.off("SIGUSR2", onReloadSignal);
  }

  return exitCode;
}

// ---------------------------------------------------------------------------
// Standalone Thread Layer (invoked by `board-tui thread <id>`)

export async function runThreadLayer(id, options = {}) {
  const client = new BoardClient(options);
  let themeMode = THEME_MODES.includes(options.theme) ? options.theme : "auto";
  const ui = {
    loading: true,
    scroll: 0,
    maxScroll: 0,
    error: "",
    notice: "",
    raw: false,
    schemas: null,
    standalone: true,
  };
  let threadData = null;
  let closed = false;
  let app = null;

  const redraw = () => {
    if (!closed && app) app.redraw();
  };

  const load = async () => {
    ui.loading = true;
    redraw();
    try {
      const [data, schemas] = await Promise.all([
        client.readThread(id),
        client.schemas().catch(() => null),
      ]);
      threadData = data;
      if (schemas) ui.schemas = schemaRegistry(schemas);
      ui.loading = false;
      ui.error = "";
    } catch (err) {
      ui.loading = false;
      ui.error = err.message || "Failed to load thread";
    }
    redraw();
  };

  app = runApp({
    mouse: true,
    theme: resolveTheme(themeMode),
    view: (frame) => {
      frame.theme = resolveTheme(themeMode);
      const res = drawThreadScreen(
        frame,
        threadData,
        ui,
        {
          onScrollChange: (next) => {
            ui.scroll = next;
          },
        },
        themeMode,
      );
      ui.maxScroll = res.maxScroll;
    },
    keys: (key, frame) => {
      if (
        key.name === "escape" ||
        matchesShortcut(key, "ctrl+q") ||
        (key.name === "char" && key.text === "q" && !key.ctrl && !key.alt)
      ) {
        closed = true;
        app.stop();
        return true;
      }
      if (key.name === "char" && !key.ctrl && !key.alt) {
        if (key.text === "j") {
          ui.scroll = Math.min(ui.maxScroll, ui.scroll + 1);
          return true;
        }
        if (key.text === "k") {
          ui.scroll = Math.max(0, ui.scroll - 1);
          return true;
        }
        if (key.text === "r") {
          void load();
          return true;
        }
        if (key.text === "v") {
          ui.raw = !ui.raw;
          return true;
        }
        if (key.text === "t") {
          themeMode = nextThemeMode(themeMode);
          return true;
        }
        if (key.text === "y" && threadData?.message?.id) {
          frame.copy(threadData.message.id);
          ui.notice = `Copied ${threadData.message.id}`;
          return true;
        }
      }
      return false;
    },
  });

  void load();
  await app.done();
  closed = true;
}

export { offersVercelLogin };
