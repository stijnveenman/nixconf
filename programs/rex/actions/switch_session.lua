rex.action{
  name = "switch_session",
  title = "Switch Session or Window...",
  run = function()
    local list = rex.call("session.list", {})
    local items = {}
    for _, session in ipairs(list and list.sessions or {}) do
      local sid = session.session_id
      local _, attach_err = rex.session.attach{ session_id = sid }
      local view = nil
      if attach_err == nil then
        view = rex.session.view{ session_id = sid }
        rex.session.detach{ session_id = sid }
      end
      local windows = view and view.windows or {}
      if #windows <= 1 then
        table.insert(items, {
          id = sid .. "#1",
          title = session.label,
          icon = "terminal",
        })
      else
        for i, window in ipairs(windows) do
          table.insert(items, {
            id = sid .. "#" .. i,
            title = session.label,
            subtitle = window.label,
            detail = tostring(i),
            icon = "terminal",
          })
        end
      end
    end

    local choice = rex.ui.pick{
      title = "Switch session",
      placeholder = "Session or window",
      items = items,
    }
    if choice == nil then return end

    local sid, index = choice:match("^(.*)#(%d+)$")
    rex.client.queue("session.select", { session_id = sid })
    if tonumber(index) > 1 then
      rex.client.queue("client.tab.goto", { index = tonumber(index) })
    end
  end,
}
