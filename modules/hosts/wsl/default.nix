# Standalone home-manager on WSL (Ubuntu, user `stiixxy`).
{
  config,
  inputs,
  ...
}: let
  hm = config.flake.modules.homeManager;
in {
  flake.homeConfigurations.stiixxy = inputs.home-manager.lib.homeManagerConfiguration {
    pkgs = inputs.nixpkgs.legacyPackages."x86_64-linux";
    modules = [
      hm.wsl
      hm.neovim
      hm.attic-cache
    ];
  };
}
