{config, ...}: let
  flakeModules = config.flake.modules;
in {
  flake.modules.homeManager.rex = {config, ...}: {
    imports = [flakeModules.homeManager.repo];

    # Rex reads ~/.config/rex/init.lua and the files it requires beside it.
    xdg.configFile."rex".source = config.lib.nixconf.source "programs/rex";
  };
}
