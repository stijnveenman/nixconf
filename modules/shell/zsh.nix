{
  flake.modules.homeManager.zsh = {pkgs, ...}: {
    home.file.".hushlogin".text = "";

    programs.readline = {
      enable = true;
      variables.bell-style = "none";
    };

    programs.zsh = {
      enable = true;
      enableCompletion = true;
      initContent = ''
        unsetopt BEEP
      '';
      plugins = [
        {
          name = "zsh-nix-shell";
          file = "nix-shell.plugin.zsh";
          src = pkgs.fetchFromGitHub {
            owner = "chisui";
            repo = "zsh-nix-shell";
            rev = "v0.8.0";
            sha256 = "1lzrn0n4fxfcgg65v0qhnj7wnybybqzs4adz7xsrkgmcsr0ii8b7";
          };
        }
      ];

      oh-my-zsh = {
        enable = true;
        plugins = ["git"];
        theme = "robbyrussell";
      };

      shellAliases = {
        lg = "lazygit";
        o = "opencode";
        x = "opencode";
      };
    };
  };
}
