-- board-tui: Vercel Board dashboard and decision queue inside Rex.
--
-- Loaded from ~/.config/rex/init.lua by `board-tui rex install`:
--   dofile("/path/to/lua/board.lua").setup({ bin = { "/path/to/node", "/path/to/board-tui.js" } })
--
-- Optional setup options:
--   bin   command list that starts board-tui
--   keys  { open = "cmd+shift+b", decisions = "...", split = "...", activity = "...", new_task = "..." }

local M = {}

local SHELL = "com.superlogical.terminal.shell"
local LABEL = "Board"

function M.setup(opts)
  opts = opts or {}
  local bin = opts.bin or { "board-tui" }
  if type(bin) == "string" then bin = { bin } end

  local function argv(...)
    local out = {}
    for _, part in ipairs(bin) do out[#out + 1] = part end
    for _, part in ipairs({ ... }) do out[#out + 1] = part end
    return out
  end

  local function local_only(ctx)
    if ctx.server ~= nil then
      error("Board: open it from a session on this Mac.", 0)
    end
  end

  local function current_window(ctx)
    local listed = rex.session.list_blocks{}
    if type(listed) ~= "table" or type(listed.blocks) ~= "table" then return nil, {} end
    local cur_window
    for _, block in ipairs(listed.blocks) do
      if block.block_id == ctx.block_id then cur_window = block.window_id end
    end
    return cur_window, listed.blocks
  end

  local function find_in_current_window(ctx, label)
    local cur_window, blocks = current_window(ctx)
    for _, block in ipairs(blocks) do
      if block.label == label and block.placement == "placed" and block.window_id == cur_window then
        return block.block_id
      end
    end
    return nil
  end

  rex.action{
    name = "board_open",
    title = "Board: Open Dashboard",
    description = "Open Vercel Board dashboard as a full overlay on your current tab (q to close).",
    category = "Board",
    keywords = "board vercel tasks agents swarm channels decisions tui dashboard",
    run = function(ctx)
      local_only(ctx)
      local found = find_in_current_window(ctx, LABEL)
      if found ~= nil then
        rex.session.focus_block{ block_id = found }
        return
      end
      local cur_window = current_window(ctx)
      local req = {
        bounds = { 0.05, 0.05, 0.90, 0.90 },
        focus = true,
        layout = { block = { flavor = SHELL, label = LABEL, options = { command = argv() } } },
      }
      if cur_window ~= nil then req.window_id = cur_window end
      local _, err = rex.session.new_layer(req)
      if err ~= nil then error("Board: couldn't open dashboard: " .. tostring(err), 0) end
    end,
  }

  rex.action{
    name = "board_split",
    title = "Board: Open Beside Current Pane",
    description = "Open Vercel Board in a split pane beside the focused pane.",
    category = "Board",
    keywords = "board split beside pane vercel tasks",
    run = function(ctx)
      local_only(ctx)
      if ctx.block_id == nil then
        local layout = { block = { flavor = SHELL, label = LABEL, options = { command = argv() } } }
        local _, err = rex.session.new_window{ window_label = LABEL, layout = layout, focus = true }
        if err ~= nil then error("Board: couldn't open tab: " .. tostring(err), 0) end
        return
      end
      local _, err = rex.session.new_split{
        anchor_id = ctx.block_id,
        direction = "horizontal",
        side = "after",
        focus = true,
        layout = { block = { flavor = SHELL, label = LABEL, options = { command = argv() } } },
      }
      if err ~= nil then error("Board: couldn't open split: " .. tostring(err), 0) end
    end,
  }

  rex.action{
    name = "board_tab",
    title = "Board: Open in New Tab",
    description = "Open Vercel Board in a dedicated Rex tab named Board.",
    category = "Board",
    keywords = "board tab window vercel tasks",
    run = function(ctx)
      local_only(ctx)
      local layout = { block = { flavor = SHELL, label = LABEL, options = { command = argv() } } }
      local _, err = rex.session.new_window{ window_label = LABEL, layout = layout, focus = true }
      if err ~= nil then error("Board: couldn't open tab: " .. tostring(err), 0) end
    end,
  }

  rex.action{
    name = "board_activity",
    title = "Board: Live Activity",
    description = "Open Vercel Board directly on the live cross-channel Activity feed.",
    category = "Board",
    keywords = "board activity feed stream tail events live",
    run = function(ctx)
      local_only(ctx)
      local cur_window = current_window(ctx)
      local req = {
        bounds = { 0.05, 0.05, 0.90, 0.90 },
        focus = true,
        layout = { block = { flavor = SHELL, label = "Board · Activity", options = { command = argv("--view", "activity") } } },
      }
      if cur_window ~= nil then req.window_id = cur_window end
      local _, err = rex.session.new_layer(req)
      if err ~= nil then error("Board: couldn't open activity layer: " .. tostring(err), 0) end
    end,
  }

  rex.action{
    name = "board_decisions",
    title = "Board: Needs You (Decisions)",
    description = "Open Vercel Board filtered directly to blocked tasks and decisions awaiting your reply.",
    category = "Board",
    keywords = "board decisions blocked needs you approve unblock",
    run = function(ctx)
      local_only(ctx)
      local cur_window = current_window(ctx)
      local req = {
        bounds = { 0.08, 0.08, 0.84, 0.84 },
        focus = true,
        layout = { block = { flavor = SHELL, label = "Board · Decisions", options = { command = argv("--view", "tasks", "--state", "blocked") } } },
      }
      if cur_window ~= nil then req.window_id = cur_window end
      local _, err = rex.session.new_layer(req)
      if err ~= nil then error("Board: couldn't open decisions layer: " .. tostring(err), 0) end
    end,
  }

  rex.action{
    name = "board_new_task",
    title = "Board: New Task…",
    description = "Open Vercel Board and immediately create a new task.",
    category = "Board",
    keywords = "board new task create assign for agent",
    run = function(ctx)
      local_only(ctx)
      local cur_window = current_window(ctx)
      local req = {
        bounds = { 0.1, 0.08, 0.8, 0.82 },
        focus = true,
        layout = { block = { flavor = SHELL, label = "Board · New Task", options = { command = argv("--new-task") } } },
      }
      if cur_window ~= nil then req.window_id = cur_window end
      local _, err = rex.session.new_layer(req)
      if err ~= nil then error("Board: couldn't open new task layer: " .. tostring(err), 0) end
    end,
  }

  for short, key in pairs(opts.keys or {}) do
    rex.bind(key, "board_" .. short)
  end
end

return M
