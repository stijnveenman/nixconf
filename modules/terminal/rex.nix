{config, ...}: let
  flakeModules = config.flake.modules;
in {
  flake.modules.homeManager.rex = {
    config,
    lib,
    pkgs,
    ...
  }: let
    cfg = config.my.rex;
    rsync = lib.getExe pkgs.rsync;
    src =
      if config.my.nixconf.liveRepoPath == null
      then "${../../programs/rex}"
      else "${config.my.nixconf.liveRepoPath}/programs/rex";
  in {
    imports = [flakeModules.homeManager.repo];

    options.my.rex.windowsConfigDir = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "/mnt/c/Users/Stiixxy/AppData/Roaming/rex";
      description = ''
        Optional Windows `%AppData%\rex` path (via WSL `/mnt/c/...`). When set,
        `programs/rex` is synced there on activation because Windows `rex.exe`
        cannot follow WSL symlinks.
      '';
    };

    config = {
      # Rex reads ~/.config/rex/init.lua and the files it requires beside it.
      xdg.configFile."rex".source = config.lib.nixconf.source "programs/rex";

      home.activation.syncRexWindowsConfig = lib.mkIf (cfg.windowsConfigDir != null) (
        lib.hm.dag.entryAfter ["writeBoundary"] ''
          target=${lib.escapeShellArg cfg.windowsConfigDir}
          if [ -d "$(dirname "$target")" ]; then
            run mkdir -p "$target"
            run ${rsync} -a --delete --no-perms --no-owner --no-group --copy-links ${lib.escapeShellArg "${src}/"} "$target/"
          fi
        ''
      );
    };
  };
}
