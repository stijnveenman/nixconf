-- Program Resume (OSC 7577) trust rules.
-- Built-in rules kept enabled: pi (pi --session <uuid>), opencode, claude.

-- Disable built-in rules for agents we don't use.
rex.set("resume.trust.codex", false)
rex.set("resume.trust.copilot", false)
rex.set("resume.trust.crush", false)
rex.set("resume.trust.gemini", false)
rex.set("resume.trust.vibe", false)

-- Resume standalone nvim and lazygit panes in their saved working directory.
rex.set("resume.trust.nvim", {
  command = { "nvim" },
  detect = true,
})

rex.set("resume.trust.lazygit", {
  command = { "lazygit" },
  detect = true,
})
