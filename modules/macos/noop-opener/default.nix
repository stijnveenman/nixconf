{...}: {
  flake.modules.homeManager.noop-opener = {
    config,
    lib,
    pkgs,
    ...
  }: let
    cfg = config.my.noopOpener;
    bundleId = "com.local.noop-opener";
    duti = lib.getExe pkgs.duti;
    lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

    extensionPlistItems =
      lib.concatMapStringsSep "\n" (ext: "          <string>${ext}</string>") cfg.extensions;

    noopOpenerApp = pkgs.stdenv.mkDerivation {
      pname = "noop-opener";
      version = "1.0";
      dontUnpack = true;

      buildPhase = ''
        $CC -fobjc-arc -O2 -framework Cocoa ${./noop-opener.m} -o noop-opener
      '';

      installPhase = ''
        app="$out/Applications/NoopOpener.app"
        mkdir -p "$app/Contents/MacOS"
        cp noop-opener "$app/Contents/MacOS/noop-opener"
        cat > "$app/Contents/Info.plist" <<'EOF'
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0">
        <dict>
          <key>CFBundleDevelopmentRegion</key>
          <string>en</string>
          <key>CFBundleExecutable</key>
          <string>noop-opener</string>
          <key>CFBundleIdentifier</key>
          <string>${bundleId}</string>
          <key>CFBundleInfoDictionaryVersion</key>
          <string>6.0</string>
          <key>CFBundleName</key>
          <string>NoopOpener</string>
          <key>CFBundlePackageType</key>
          <string>APPL</string>
          <key>CFBundleShortVersionString</key>
          <string>1.0</string>
          <key>CFBundleVersion</key>
          <string>1</string>
          <key>LSBackgroundOnly</key>
          <true/>
          <key>CFBundleDocumentTypes</key>
          <array>
            <dict>
              <key>CFBundleTypeName</key>
              <string>Text and Source Code</string>
              <key>CFBundleTypeRole</key>
              <string>Editor</string>
              <key>LSHandlerRank</key>
              <string>Alternate</string>
              <key>LSItemContentTypes</key>
              <array>
                <string>public.text</string>
                <string>public.plain-text</string>
                <string>public.source-code</string>
                <string>public.script</string>
                <string>public.shell-script</string>
                <string>${bundleId}.code-file</string>
                <string>public.data</string>
              </array>
            </dict>
          </array>
          <key>UTImportedTypeDeclarations</key>
          <array>
            <dict>
              <key>UTTypeIdentifier</key>
              <string>${bundleId}.code-file</string>
              <key>UTTypeDescription</key>
              <string>Source Code or Text File</string>
              <key>UTTypeConformsTo</key>
              <array>
                <string>public.plain-text</string>
                <string>public.source-code</string>
              </array>
              <key>UTTypeTagSpecification</key>
              <dict>
                <key>public.filename-extension</key>
                <array>
        ${extensionPlistItems}
                </array>
              </dict>
            </dict>
          </array>
        </dict>
        </plist>
        EOF
      '';
    };

    dutiEntries =
      ["${bundleId} ${bundleId}.code-file all"]
      ++ map (uti: "${bundleId} ${uti} all") cfg.utis
      ++ map (ext: "${bundleId} .${ext} all") cfg.extensions;

    dutiConfig = pkgs.writeText "noop-opener.duti" (lib.concatStringsSep "\n" dutiEntries + "\n");
  in {
    options.my.noopOpener = {
      utis = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [
          "public.plain-text"
          "public.source-code"
          "public.script"
          "public.shell-script"
          "public.json"
          "public.yaml"
          "public.xml"
          "public.css"
        ];
        description = "macOS UTIs to bind to the background no-op opener.";
      };

      extensions = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [
          "bash"
          "bashrc"
          "bat"
          "c"
          "cc"
          "cfg"
          "cjs"
          "clj"
          "cljs"
          "cmake"
          "cmd"
          "conf"
          "config"
          "containerfile"
          "cpp"
          "cs"
          "css"
          "csv"
          "cxx"
          "dart"
          "diff"
          "dockerfile"
          "editorconfig"
          "env"
          "erb"
          "ex"
          "exs"
          "fish"
          "fs"
          "go"
          "gradle"
          "graphql"
          "groovy"
          "h"
          "hbs"
          "hcl"
          "hh"
          "hpp"
          "hs"
          "hxx"
          "ini"
          "ipynb"
          "java"
          "js"
          "json"
          "jsonc"
          "jsx"
          "kt"
          "kts"
          "less"
          "lock"
          "log"
          "lua"
          "m"
          "makefile"
          "markdown"
          "md"
          "mdx"
          "mjs"
          "mk"
          "ml"
          "mli"
          "mm"
          "nix"
          "patch"
          "php"
          "pl"
          "plist"
          "prisma"
          "properties"
          "ps1"
          "py"
          "pyi"
          "r"
          "rb"
          "rs"
          "rst"
          "sass"
          "scss"
          "sh"
          "sql"
          "svelte"
          "swift"
          "tex"
          "tf"
          "tfvars"
          "toml"
          "ts"
          "tsx"
          "txt"
          "vue"
          "xml"
          "yaml"
          "yml"
          "zig"
          "zsh"
          "zshenv"
          "zshrc"
        ];
        description = "File extensions (without leading dot) to bind to the background no-op opener.";
      };
    };

    config = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin {
      home.packages = [noopOpenerApp];

      home.activation.registerNoopOpener = lib.hm.dag.entryAfter ["writeBoundary"] ''
        run ${lsregister} -f ${lib.escapeShellArg "${noopOpenerApp}/Applications/NoopOpener.app"}
        run ${duti} ${dutiConfig}
      '';
    };
  };
}
