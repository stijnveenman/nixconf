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
  name = "create_worktree",
  title = "Create Worktree",
  args = { branch = "string?" },
  run = function(ctx, args)
    local branch = args.branch
    if not branch then
      local why
      branch, why = rex.ui.input{
        title = "Create Worktree",
        placeholder = "Branch name",
        confirm = "Create",
      }
      if branch == nil then
        if why == "cancelled" then return end
        error("input failed: " .. tostring(why), 0)
      end
    end

    branch = branch:match("^%s*(.-)%s*$")
    if branch == "" then return end

    local _, err = rex.session.new_block{
      flavor = terminal .. ".shell",
      options = {
        command = { "wt-start", "--", branch },
        cwd = cwd_of(ctx),
        exit = { on_completion = true, quick_exit_threshold_ms = 0 },
      },
    }
    if err ~= nil then error(err, 0) end
  end,
}
