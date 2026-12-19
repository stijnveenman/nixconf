rex.action{
  name = "cycle_tab",
  title = "Cycle Tab in Session",
  args = { delta = "integer" },
  run = function(ctx, args)
    local view = assert(rex.session.view{})
    local windows = view.windows or {}
    if #windows <= 1 then return end
    for i, w in ipairs(windows) do
      if w.focused_block_id == ctx.block_id then
        local target = ((i - 1 + args.delta) % #windows) + 1
        rex.client.queue("session.select", { session_id = ctx.session_id, window_id = windows[target].window_id })
        return
      end
    end
  end,
}
