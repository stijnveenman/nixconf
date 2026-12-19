-- Default Rex shortcuts we intentionally keep enabled.
rex.bind("cmd+p", "pane.go_to")
rex.bind("shift+cmd+p", "client.palette.toggle")
rex.bind("shift+cmd+c", "pane.copy_mode.enter")
rex.bind("cmd+backspace", "pane.send_key", { key = "ctrl+u" })
