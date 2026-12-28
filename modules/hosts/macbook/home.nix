{
  config,
  inputs,
  ...
}: let
  hm = config.flake.modules.homeManager;
in {
  flake.modules.homeManager.macbook = {
    pkgs,
    config,
    ...
  }: {
    imports = [
      hm.git
      hm.nh
      hm.cli-tools
      hm.acli
      hm.tuicr
      hm.hunk
      hm.ghostty
      hm.rex
      hm.noop-opener
      hm.opencode
      hm.pi
      hm.agent-skills
      hm.worktrunk
      hm.zsh
      hm.process-compose
      hm.lazygit
      hm.tailscale-hosts
    ];

    my.nh.subcommand = "home";
    my.nh.homeFlake = "/Users/${config.home.username}/Documents/nixconf";
    my.git.userEmail = "stijn.veenman@schiphol.nl";
    my.git.sshSigningPublicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIORX2ooYwWuacnHMvtFDoEGiNeJs1XllK/e+MZzrpkuf";
    my.nixconf.liveRepoPath = "${config.home.homeDirectory}/Documents/nixconf";
    my.worktrunk.worktreePath = "~/Documents/.wt-worktrees/{{ repo }}/{{ branch | sanitize_hash }}";

    nixpkgs.config.allowUnfree = true;

    home.username = "sv";
    home.homeDirectory = "/Users/sv";

    home.stateVersion = "24.05";

    home.sessionVariables = {
      # Pin nix-shell's <nixpkgs> to this flake's nixpkgs.
      NIX_PATH = "nixpkgs=${inputs.nixpkgs}";
      RUSH_PARALLELISM = "60%";
      # macOS Application Firewall (state 2) drops connections to our own Tailscale IP.
      LAVISH_AXI_HOST = "127.0.0.1";
    };

    # Local user bins (e.g. twg, used by the /handoff command) and Nix profile
    # bins on PATH for non-interactive login shells (e.g. Rex popup commands).
    home.sessionPath = [
      "$HOME/.local/bin"
      "$HOME/.nix-profile/bin"
      "/nix/var/nix/profiles/default/bin"
    ];

    home.packages = [
      pkgs._1password-cli
      inputs.pi.packages.${pkgs.stdenv.hostPlatform.system}.default
      pkgs.todoist-cli
      pkgs.git-crypt
      pkgs.agent-browser

      # formatting
      pkgs.nixd
      pkgs.alejandra

      # fonts
      (pkgs.runCommand "jetbrains-mono-nerd-font-mono" {} ''
        mkdir -p $out/share/fonts/truetype/NerdFonts/JetBrainsMono
        ln -s ${pkgs.nerd-fonts.jetbrains-mono}/share/fonts/truetype/NerdFonts/JetBrainsMono/JetBrainsMonoNerdFontMono-*.ttf \
          $out/share/fonts/truetype/NerdFonts/JetBrainsMono/
      '')
    ];

    programs.zsh.shellAliases = {
      ri = "rush install";
      rb = "rush build";
      rbt = "rush build --to";

      ac = "cd ~/Documents/airport-control/";
    };

    programs.home-manager.enable = true;

    # Treat the macOS Option key as Alt/Meta so terminal keybinds work.
    programs.ghostty.settings.macos-option-as-alt = true;
  };
}
