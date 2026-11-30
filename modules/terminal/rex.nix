{config, ...}: let
  flakeModules = config.flake.modules;
in {
  flake.modules.homeManager.rex = {config, ...}: {
    imports = [flakeModules.homeManager.repo];

    # Rex reads ~/.config/rex/init.lua; link it to the live checkout.
    xdg.configFile."rex/init.lua".source = config.lib.nixconf.source "programs/rex/init.lua";
  };
}
