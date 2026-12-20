local terminal = "com.superlogical.terminal"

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
          options = { command = command, cwd = cwd_of(ctx) },
        },
      }
      if err ~= nil then error(err, 0) end
    end,
  }
end

popup("lazygit_popup", "lazygit", { "lazygit" })
popup("gh_dash_popup", "gh dash", { "gh-dash" })
popup("wt_start_popup", "wt start", { "wt-start" })
popup("temp_shell_popup", "temp shell")
