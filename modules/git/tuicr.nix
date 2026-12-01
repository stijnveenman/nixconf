{
  flake.modules.homeManager.tuicr = {pkgs, ...}: {
    home.packages = [pkgs.tuicr];

    # tuicr reads this from $XDG_CONFIG_HOME/tuicr/config.toml.
    # These settings fit the Catppuccin/Ghostty, Neovim, and PR-review workflow.
    xdg.configFile."tuicr/config.toml".text = ''
      theme = "catppuccin-mocha"
      diff_view = "side-by-side"
      compact_folders = true
      show_reviewed = false
      show_pr_checks = true
      editor = "nvim"
      comment_vim = true
      scroll_offset = 5
      ignore_whitespace = true
      q_quits = true
      no_update_check = true
      diff_watch_interval_ms = 1000

      [forge]
      comment_type_prefix = false

      [export]
      session_header = false
    '';
  };
}
