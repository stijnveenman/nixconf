{
  flake.modules.homeManager.process-compose = {
    config,
    pkgs,
    ...
  }: let
    yaml = pkgs.formats.yaml {};
  in {
    home.sessionVariables = {
      # process-compose uses adrg/xdg, which defaults to ~/Library/Application Support
      # on macOS unless PROC_COMP_CONFIG is set.
      PROC_COMP_CONFIG = "${config.xdg.configHome}/process-compose";
      PC_HIDE_DISABLED_PROC = "1";
    };

    xdg.configFile."process-compose/settings.yaml".source = yaml.generate "process-compose-settings.yaml" {
      theme = "Catppuccin Mocha";
      sort = {
        by = "STATUS";
        isReversed = false;
      };
      disable_exit_confirmation = false;
    };

    xdg.configFile."process-compose/shortcuts.yaml".source = yaml.generate "process-compose-shortcuts.yaml" {
      shortcuts = {
        quit.shortcut = "q";
        process_start.shortcut = "s";
        process_stop.shortcut = "x";
        process_restart.shortcut = "r";
        process_info.shortcut = "i";
        log_follow.shortcut = "f";
        log_wrap.shortcut = "w";
        log_screen.shortcut = "L";
        process_screen.shortcut = "P";
        clear_log.shortcut = "c";
        help.shortcut = "?";
        term_exit.shortcut = "Ctrl-\\";
      };
    };
  };
}
