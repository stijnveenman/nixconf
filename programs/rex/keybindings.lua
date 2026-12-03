-- Herdr keybindings (prefix ctrl+a) ported to Rex. Herdr workspaces map to
-- Rex sessions and Herdr panes/tabs to Rex panes/tabs.
local prefix = "ctrl+a>"

local function bind(key, action, args)
  rex.bind(prefix .. key, action, args)
end

-- workspaces
bind("g", "pane.go_to")
bind("w", "session.switch")
bind("space", "switch_session")
bind("shift+n", "new_session")
bind("shift+w", "session.rename")
bind("shift+d", "session.close")

-- tabs
bind("c", "client.tab.new")
bind("n", "client.tab.next")
bind("p", "client.tab.previous")
bind("shift+t", "client.tab.rename")
bind("shift+x", "client.tab.close")
for i = 1, 9 do
  bind(tostring(i), "client.tab.goto", { index = i })
end

-- panes
bind("h", "pane.focus.left")
bind("j", "pane.focus.down")
bind("k", "pane.focus.up")
bind("l", "pane.focus.right")
bind("shift+h", "pane.move.left")
bind("shift+j", "pane.move.down")
bind("shift+k", "pane.move.up")
bind("shift+l", "pane.move.right")
bind("tab", "pane.focus_next")
bind("shift+tab", "pane.focus_previous")
bind("v", "pane.split.right")
bind("-", "pane.split.down")
bind("x", "pane.close")
bind("z", "pane.zoom")
bind("shift+p", "pane.rename")
bind("[", "pane.copy_mode.enter")

local terminal = "com.superlogical.terminal"

-- misc
bind("b", "client.sidebar.toggle")
bind("s", "client.settings")
bind("shift+r", "client.config.reload")

-- resize mode
rex.mode("resize", { exclusive = true })
bind("r", "client.mode.enter", { name = "resize" })
for key, direction in pairs({
  h = "left", j = "down", k = "up", l = "right",
  left = "left", down = "down", up = "up", right = "right",
}) do
  rex.bind("resize/" .. key, "pane.resize", { direction = direction })
end
rex.bind("resize/enter", "client.mode.exit")

-- direct ctrl+hjkl pane navigation. Keys go to Rex before the terminal, so
-- nvim keeps them (smart-splits calls `rex do focus_direction` at its edge).
rex.action{
  name = "focus_direction",
  title = "Focus Pane in Direction",
  args = { direction = "string" },
  run = function(ctx, args)
    local _, err = rex.session.focus_direction{ direction = args.direction }
    if err ~= nil then error(err, 0) end
  end,
}

local function focus_unless_nvim(key, direction)
  rex.bind(key, function(ctx)
    local r = rex.block.call(terminal, "process", { block_id = ctx.block_id })
    local fg = r and r.foreground
    if fg and (fg.name == "nvim" or fg.name == "vim") then
      return false
    end
    rex.session.focus_direction{ direction = direction }
    return true
  end)
end

focus_unless_nvim("ctrl+h", "left")
focus_unless_nvim("ctrl+j", "down")
focus_unless_nvim("ctrl+k", "up")
focus_unless_nvim("ctrl+l", "right")

rex.bind("shift+cmd+p", "client.palette.toggle")

-- popups
local home = os.getenv("HOME")

local function cwd_of(ctx)
  local r = rex.block.call(terminal, "pwd", { block_id = ctx.block_id })
  local pwd = r and r.pwd
  if not pwd then return nil end
  pwd = pwd:gsub("^file://[^/]*", "")
  return (pwd:gsub("%%(%x%x)", function(h) return string.char(tonumber(h, 16)) end))
end

local function popup(name, title, command)
  rex.action{
    name = name,
    title = title,
    run = function(ctx)
      local _, err = rex.session.new_layer{
        bounds = { 0.1, 0.1, 0.8, 0.8 },
        focus = true,
        layout = rex.layout.block{
          flavor = terminal .. ".shell",
          options = { command = command, shell = "none", cwd = cwd_of(ctx) },
        },
      }
      if err ~= nil then error(err, 0) end
    end,
  }
end

popup("lazygit_popup", "lazygit", { home .. "/.nix-profile/bin/lazygit" })
popup("gh_dash_popup", "gh dash", { home .. "/.nix-profile/bin/gh-dash" })
popup("wt_start_popup", "wt start", { home .. "/.nix-profile/bin/wt-start" })
popup("temp_shell_popup", "temp shell", { home .. "/.nix-profile/bin/zsh" })

bind("shift+g", "wt_start_popup")
rex.bind("ctrl+g", "lazygit_popup")
rex.bind("ctrl+-", "gh_dash_popup")
rex.bind("ctrl+/", "temp_shell_popup")
