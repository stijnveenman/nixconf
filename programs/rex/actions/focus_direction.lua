-- Called by smart-splits (`rex do focus_direction`) at nvim's edge.
rex.action{
  name = "focus_direction",
  title = "Focus Pane in Direction",
  args = { direction = "string" },
  run = function(ctx, args)
    local _, err = rex.session.focus_direction{ direction = args.direction }
    if err ~= nil then error(err, 0) end
  end,
}
