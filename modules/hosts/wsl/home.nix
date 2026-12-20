{
  config,
  inputs,
  ...
}: let
  hm = config.flake.modules.homeManager;
in {
  flake.modules.homeManager.wsl = {
    pkgs,
    config,
    ...
  }: {
    imports = [
      hm.git
      hm.nh
      hm.cli-tools
      hm.tuicr
      hm.hunk
      hm.rex
      hm.opencode
      hm.pi
      hm.agent-skills
      hm.claude-remote-control
      hm.worktrunk
      hm.zsh
      hm.lazygit
      hm.gh-dash
      hm.pr-review
    ];

    my.nh.subcommand = "home";
    my.nh.homeFlake = "${config.home.homeDirectory}/nixconf";
    my.git.userEmail = "veenman.stijn@gmail.com";
    my.git.sshSigningKeyPath = "${config.home.homeDirectory}/.ssh/id_rsa";
    my.git.sshSigningPublicKey = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQDEMAJcrZyQO+GjGmq+83Us/TpNj6dn7q41K9OsYXWK9aXg34Ky+P7Mcti5ikU4SaZRyjw90JisocvUVXu3bag831+Qn0L1nawBkYx0ZDr0lrhqBwX/18EtRFgQMZMuxggQzUm2nWmpTve543ZIXylloJIgiJQiL24RBGvVENA1o76iuZZlrJKNV8gz/m4Hznou5r2akM1TCNZEcYqUK+qqaYQdR0c/GLIaZ+2Ju80lZbkSpbI2oC16aQmVPucWmTshGwQzECD1Pwz1IKwoC/FGCd6h22aYSwKxk1SqNVZ1gAWFgjAmFDfOutPI9kvpL2Qafg7Il4PUE1oUrNby891lhaBoWZirZ7lklZ79j0NHDgSnG7D6rCW+e7ONppdoJvZASBcMCmi2+nIQ1h3cOJXoiXBeYjE/GcBg3qGrpGoxwWfivKdxlIlyZxgt5yKBgC6o+7t1GWNTKqSRN/WjUBOQDGrSshGa3lMGXZyZDGqJkOqMegHjSpBp+MmalcqW1Vc=";
    my.nixconf.liveRepoPath = "${config.home.homeDirectory}/nixconf";
    my.rex.windowsConfigDir = "/mnt/c/Users/Stiixxy/AppData/Roaming/rex";

    nixpkgs.config.allowUnfree = true;

    home.username = "stiixxy";
    home.homeDirectory = "/home/stiixxy";
    home.stateVersion = "24.05";

    home.sessionVariables = {
      NIX_PATH = "nixpkgs=${inputs.nixpkgs}";
    };

    home.sessionPath = ["$HOME/.local/bin"];

    home.packages = [
      inputs.pi.packages.${pkgs.stdenv.hostPlatform.system}.default
      pkgs.nixd
      pkgs.alejandra
    ];

    programs.lazygit.settings.git.autoFetch = false;
    programs.home-manager.enable = true;
  };
}
