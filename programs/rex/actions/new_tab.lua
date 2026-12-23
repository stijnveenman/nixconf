local terminal = "com.superlogical.terminal"

local function cwd_of(ctx)
  if not ctx.block_id then return nil end
  local r = rex.block.call(terminal, "pwd", { block_id = ctx.block_id })
  local pwd = r and r.pwd
  if pwd then
    pwd = pwd:gsub("^file://[^/]*", "")
    return (pwd:gsub("%%(%x%x)", function(h) return string.char(tonumber(h, 16)) end))
  end
  local p = rex.block.call(terminal, "process", { block_id = ctx.block_id })
  return p and ((p.foreground and p.foreground.cwd) or (p.child and p.child.cwd)) or nil
end

rex.action{
  name = "new_tab",
  title = "New Tab Here",
  run = function(ctx)
    local view, view_err = rex.session.view{}
    if view_err ~= nil then error(view_err, 0) end

    local windows = view.windows or {}
    local current_idx
    for i, w in ipairs(windows) do
      if ctx.block_id and w.focused_block_id == ctx.block_id then
        current_idx = i
        break
      end
      if w.window_id == view.active_window_id then
        current_idx = i
      end
    end

    local label = current_idx and windows[current_idx].label or nil
    local next_window_id = current_idx and windows[current_idx + 1] and windows[current_idx + 1].window_id or nil

    local created, err = rex.session.new_window{
      window_label = label,
      focus = true,
      layout = rex.layout.block{
        flavor = terminal .. ".shell",
        options = { cwd = cwd_of(ctx) },
      },
    }
    if err ~= nil then error(err, 0) end

    if next_window_id ~= nil then
      local _, move_err = rex.session.move_window{
        window_id = created.window_id,
        before_window_id = next_window_id,
      }
      if move_err ~= nil then error(move_err, 0) end
    end

    -- Wait briefly so the client's async structure fetch sees the new window
    -- before the queued session.select runs.
    if package.config:sub(1, 1) == "\\" then
      rex.exec{ "powershell", "-NoProfile", "-Command", "Start-Sleep -Milliseconds 50" }
    else
      rex.exec{ "sleep", "0.05" }
    end

    rex.client.queue("session.select", {
      session_id = ctx.session_id,
      window_id = created.window_id,
    })
  end,
}
