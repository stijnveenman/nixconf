local terminal = "com.superlogical.terminal"

rex.action{
  name = "new_session",
  title = "New Session in Project...",
  run = function(ctx)
    local listing = rex.block.call(terminal, "list_dir", {
      block_id = ctx.block_id,
      path = "~/Documents",
    })
    local items = {}
    for _, entry in ipairs(listing and listing.entries or {}) do
      if entry.name:sub(1, 1) ~= "." then
        table.insert(items, {
          id = listing.path .. "/" .. entry.name,
          title = entry.name,
          subtitle = "~/Documents/" .. entry.name,
          icon = "folder",
        })
      end
    end
    table.sort(items, function(a, b)
      return a.title:lower() < b.title:lower()
    end)

    local choice = rex.ui.pick{
      title = "New session",
      placeholder = "Project, or type a name",
      items = items,
      allow_other = true,
    }
    if choice == nil then return end

    local label, cwd
    if type(choice) == "table" then
      label = choice.text
    else
      label = choice:match("[^/]+$")
      cwd = choice
    end
    if label == "" then label = nil end

    local session, err = rex.call("session.create", {
      label = label,
      initial_windows = {
        {
          layout = rex.layout.block{
            flavor = terminal .. ".shell",
            options = { cwd = cwd },
          },
        },
      },
    })
    if err ~= nil then error(err, 0) end
    rex.client.queue("session.select", { session_id = session.session_id })
  end,
}
