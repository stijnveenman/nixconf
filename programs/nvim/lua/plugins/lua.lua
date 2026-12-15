return {
  { "donofriov/rex-luals", lazy = true },
  {
    "folke/lazydev.nvim",
    opts = function(_, opts)
      opts.library = opts.library or {}
      table.insert(opts.library, { path = "rex-luals/library", words = { "rex%." } })
    end,
  },
}
