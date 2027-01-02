{
  description = "Vendored agent tooling for ~/.config/opencode (opencode, kindex, gitnexus, sim, advocate, meditate, pact, signet-eval, splash)";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/0dd31db7e6dbf9ce05697c4545f6fe01accec994";
    flake-utils.url = "github:numtide/flake-utils";

    kindex.url = "github:wandercom/kindex/c48cba2b2bf79dff3b8b092f6ac328775bc3e650"; # tag v0.57.0
    kindex.flake = false;
  };

  outputs = { self, nixpkgs, flake-utils, kindex }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = nixpkgs.legacyPackages.${system};
        isDarwin = pkgs.stdenv.hostPlatform.isDarwin;

        # GitNexus — Graph-powered code intelligence for AI agents.
        gitnexus = pkgs.buildNpmPackage {
          pname = "gitnexus";
          version = "1.6.12";

          src = pkgs.fetchgit {
            url = "https://github.com/abhigyanpatwari/GitNexus.git";
            rev = "c4ecf398de637cf779ab2238e69958cfd5d601ce"; # tag v1.6.12 (dereferenced to its commit)
            hash = "sha256-iYixHnkHlisEsQp72dIR2p4BHEXkG6EuLhyhvarf0Gw=";
            name = "GitNexus"; # stable basename for sourceRoot; fetch output must stay ./GitNexus
          };

          sourceRoot = "GitNexus/gitnexus";

          npmDepsHash = "sha256-hDx5o0x9x3wPqSGcw+ciA6ScAjMSqonJfyNT0ZYXgng=";

          nativeBuildInputs = with pkgs; [
            python3
            pkg-config
          ] ++ pkgs.lib.optionals isDarwin [ makeWrapper ];

          nodejs = pkgs.nodejs_22;

          npmBuildScript = "build";

          # Dependency lifecycle scripts may download platform binaries. Run
          # only GitNexus's offline vendored-grammar setup explicitly below.
          npmFlags = [ "--ignore-scripts" ];

          postPatch = ''
            substituteInPlace scripts/build.js \
              --replace-fail \
                "const SHARED_ROOT = path.resolve(ROOT, '..', 'gitnexus-shared');" \
                "const SHARED_ROOT = path.resolve(ROOT, 'gitnexus-shared');"
          '';

          preBuild = ''
            cp -R ../gitnexus-shared ./gitnexus-shared
            chmod -R u+w ./gitnexus-shared
            ln -s ../node_modules ./gitnexus-shared/node_modules
            rm ./node_modules/gitnexus-shared
            ln -s ../gitnexus-shared ./node_modules/gitnexus-shared

            node scripts/build-tree-sitter-grammars.cjs
          '';

          preInstall = ''
            rm ./node_modules/gitnexus-shared
            rm -rf ./gitnexus-shared
          '';

          postInstall = ''
            pushd "$out/lib/node_modules/gitnexus"
            node node_modules/@ladybugdb/core/install.js
            node scripts/build-tree-sitter-grammars.cjs
            popd
          '';

          # LadybugDB's macOS rpaths cover Homebrew and MacPorts, but not Nix.
          postFixup = pkgs.lib.optionalString isDarwin ''
            wrapProgram "$out/bin/gitnexus" \
              --prefix DYLD_FALLBACK_LIBRARY_PATH : ${pkgs.openssl.out}/lib
          '';

          meta = {
            description = "Graph-powered code intelligence for AI agents";
            homepage = "https://github.com/abhigyanpatwari/GitNexus";
            platforms = pkgs.lib.platforms.all;
          };
        };

        # Kindex — persistent knowledge graph CLI + MCP server (kin, kin-mcp).
        # The provider-default patch sources kindex's config provider default from LOCAL_LLM_PROVIDER.
        kindex-pkg = pkgs.python3Packages.buildPythonApplication rec {
          pname = "kindex";
          version = "0.57.0";
          pyproject = true;

          src = kindex;

          # The extraction-budget patch caps the existing-titles block in the extraction prompt and makes the extraction output budget configurable via llm.extract_max_tokens.
          # The OpenAI-base-url patch lets the OpenAI provider honor the OPENAI_BASE_URL env var so non-api.openai.com endpoints (e.g. tower, oMLX) can be used.
          patches = [ ./patches/kindex-wrapper-provider-default.patch ./patches/kindex-extract-prompt-budget.patch ./patches/kindex-openai-base-url.patch ./patches/kindex-decay-tz-normalize.patch ];

          build-system = [ pkgs.python3Packages.hatchling ];

          dependencies = with pkgs.python3Packages; [
            pydantic
            pyyaml
            networkx
            numpy
            python-dateutil
            anthropic
            cronsim
            dateparser
            mcp
            sqlite-vec
            rfc8785
            cryptography
            sentence-transformers
          ];

          doCheck = false;

          pythonImportsCheck = [ "kindex" "sentence_transformers" ];

          meta = {
            description = "Persistent knowledge graph for AI workflows (kin, kin-mcp)";
            homepage = "https://github.com/wandercom/kindex";
            license = pkgs.lib.licenses.mit;
            platforms = pkgs.lib.platforms.all;
          };
        };

        anthropic-meditate = pkgs.python3Packages.anthropic.overridePythonAttrs (_old: rec {
          version = "0.122.0";

          src = pkgs.fetchPypi {
            pname = "anthropic";
            inherit version;
            hash = "sha256-/+xWrpZlfI0Z+ldeyW8UDzgMNToHq31huS6xjuZTZgE=";
          };

          postPatch = (_old.postPatch or "") + ''
            substituteInPlace src/anthropic/lib/tools/agent_toolset.py \
              --replace-fail '"/bin/bash"' '"${pkgs.bash}/bin/bash"'
          '';
        });

        # Meditate — recoverable consolidation for Claude and Codex directives.
        meditate = pkgs.python3Packages.buildPythonApplication rec {
          pname = "meditate-agent";
          version = "0.6.0";
          pyproject = true;

          src = pkgs.fetchFromGitHub {
            owner = "wandercom";
            repo = "meditate";
            rev = "a244b4de5e2cfc0e47b0c6beffb57622e1290183"; # tag v0.6.0
            hash = "sha256-wwv+2IeUMqP95/nF7z0gEb6/dG/pfvQ7CGeTDCZGX2U=";
          };

          build-system = [ pkgs.python3Packages.hatchling ];
          dependencies = [ anthropic-meditate ];
          nativeCheckInputs = [ pkgs.python3Packages.pytestCheckHook ];
          pythonImportsCheck = [ "meditate" ];

          meta = {
            description = "Recoverable consolidation of Claude and Codex behavioral directives";
            homepage = "https://github.com/wandercom/meditate";
            license = pkgs.lib.licenses.mit;
            mainProgram = "meditate";
            platforms = pkgs.lib.platforms.all;
          };
        };

        # PACT — contract-first multi-agent software engineering framework (pact).
        pact = pkgs.python3Packages.buildPythonApplication rec {
          pname = "pact-agents";
          version = "1.2.0";
          pyproject = true;

          src = pkgs.fetchPypi {
            pname = "pact_agents";
            inherit version;
            hash = "sha256-uZN+nC3zTKzmqaPoMdX0obhlCAAkDSjm/eqpJEMc8mM=";
          };

          build-system = [ pkgs.python3Packages.hatchling ];

          dependencies = with pkgs.python3Packages; [
            pydantic
            pyyaml
            anthropic
            openai
            google-genai
            mcp
          ];

          doCheck = false;

          meta = {
            description = "Contract-first multi-agent software engineering (pact, pact-mcp)";
            homepage = "https://github.com/jmcentire/pact";
            license = pkgs.lib.licenses.mit;
            mainProgram = "pact";
            platforms = pkgs.lib.platforms.all;
          };
        };

        # Transmogrifier — library dependency of advocate; not exposed as a package.
        transmogrifier = pkgs.python3Packages.buildPythonPackage rec {
          pname = "transmogrifier";
          version = "0.3.1";
          pyproject = true;

          src = pkgs.fetchFromGitHub {
            owner = "wandercom";
            repo = "transmogrifier";
            rev = "dd1b3e71c402e233ba7044ab2af55a8de6a098b1"; # tag v0.3.1
            hash = "sha256-++ZXo5cQKc+1pDTomfpF74AryVo0+K80wZWJNyR/mmA=";
          };

          build-system = [ pkgs.python3Packages.hatchling ];

          dependencies = with pkgs.python3Packages; [
            pydantic
            pyyaml
            anthropic
            openai
            google-genai
            mcp
          ];

          doCheck = false;

          meta = {
            description = "Register-aware prompt translation (transmogrify, transmog-mcp)";
            homepage = "https://github.com/wandercom/transmogrifier";
            license = pkgs.lib.licenses.mit;
            platforms = pkgs.lib.platforms.all;
          };
        };

        # Advocate — six-persona adversarial review engine.
        advocate = pkgs.python3Packages.buildPythonApplication rec {
          pname = "advocate";
          version = "0.1.5";
          pyproject = true;

          src = pkgs.fetchFromGitHub {
            owner = "jmcentire";
            repo = "advocate";
            rev = "12d595c9eaf86bdd14a4808bafa7c1a72dcfa6b5";
            hash = "sha256-GNE7WunmX6DD2+V3Sk6d0eAqNwwC7XDe0f5FI6JGQhY=";
          };

          build-system = [ pkgs.python3Packages.hatchling ];

          dependencies = (with pkgs.python3Packages; [
            click
            jinja2
            pydantic
            pyyaml
            anthropic
            openai
            google-genai
          ]) ++ [ transmogrifier ];

          doCheck = false;

          meta = {
            description = "Six-persona adversarial review engine (advocate)";
            homepage = "https://github.com/jmcentire/advocate";
            license = pkgs.lib.licenses.mit;
            mainProgram = "advocate";
            platforms = pkgs.lib.platforms.all;
          };
        };

        # Simulacrum — Jeremy-style adversarial architecture and idea review (sim).
        simulacrumPython = pkgs.python3.withPackages (pythonPackages: with pythonPackages; [
          anthropic
          openai
        ]);

        sim = pkgs.stdenvNoCC.mkDerivation {
          pname = "simulacrum";
          version = "0-e57687a";

          src = pkgs.fetchFromGitHub {
            owner = "wandercom";
            repo = "simulacrum";
            rev = "e57687a8e1cf5a17fd26c392400a70bab0854c8d";
            hash = "sha256-bVP5TAnqYs43pWjBDEVD3trhh2zDVPMGlAYMnGi9HbQ=";
          };

          nativeBuildInputs = [ pkgs.makeWrapper ];
          dontBuild = true;

          installPhase = ''
            runHook preInstall
            install -Dm755 run.py "$out/libexec/simulacrum/run.py"
            install -d "$out/libexec/simulacrum/fly_v8"
            cp -r fly_v8/agents "$out/libexec/simulacrum/fly_v8/agents"
            install -Dm644 fly_v8/data/adversarial_pairs_annotated.json \
              "$out/libexec/simulacrum/fly_v8/data/adversarial_pairs_annotated.json"
            PYTHONPATH="$out/libexec/simulacrum/fly_v8" ${simulacrumPython}/bin/python -c \
              "from agents.dispatcher import Dispatcher"
            makeWrapper ${simulacrumPython}/bin/python "$out/bin/sim" \
              --add-flags "$out/libexec/simulacrum/run.py" \
              --run 'if [ -z "''${OPENAI_API_KEY:-}" ]; then unset GENERALIST_MODEL; fi'
            runHook postInstall
          '';

          meta = {
            description = "Jeremy-style adversarial review CLI (sim)";
            homepage = "https://github.com/wandercom/simulacrum";
            license = pkgs.lib.licenses.mit;
            mainProgram = "sim";
            platforms = pkgs.lib.platforms.all;
          };
        };

        # kin-embed — local-embedding helper: prime the Hugging Face model cache
        # and reset a store's vector tables for a provider switch. Built on its
        # own python env so it shares kindex's torch in the store. The helper
        # lives in tools/kin-embed.py; the hyphenated binding is the flake
        # package name, so the python module and pname stay underscore-safe.
        kinEmbedPython = pkgs.python3.withPackages (pythonPackages: with pythonPackages; [
          sentence-transformers
          sqlite-vec
        ]);

        kin-embed = pkgs.stdenvNoCC.mkDerivation rec {
          pname = "kin_embed";
          version = kindex-pkg.version;

          # Only tools/ is needed; `./.` would copy the whole repo, including
          # secrets/ and config, into a world-readable store path.
          src = ./tools;

          nativeBuildInputs = [ pkgs.makeWrapper ];
          dontBuild = true;

          installPhase = ''
            runHook preInstall
            install -Dm644 kin-embed.py "$out/libexec/kin-embed/kin_embed.py"
            makeWrapper ${kinEmbedPython}/bin/python "$out/bin/kin-embed" \
              --add-flags "$out/libexec/kin-embed/kin_embed.py"
            runHook postInstall
          '';

          # Catches a broken helper at build time rather than at the operator's
          # first fetch or reset.
          doInstallCheck = true;
          installCheckPhase = ''
            ${kinEmbedPython}/bin/python -c 'import sentence_transformers, sqlite_vec'
            PYTHONPATH="$out/libexec/kin-embed" ${kinEmbedPython}/bin/python -c \
              'import kin_embed; kin_embed.main(["fetch", "--help"])'
          '';

          meta = {
            description = "Local embedding model cache and vector-index reset helper (kin-embed)";
            license = pkgs.lib.licenses.mit;
            mainProgram = "kin-embed";
            platforms = pkgs.lib.platforms.all;
          };
        };

        # signet-eval — deterministic authorization for AI agent tool calls.
        signet-eval = pkgs.rustPlatform.buildRustPackage rec {
          pname = "signet-eval";
          version = "3.13.0";

          src = pkgs.fetchFromGitHub {
            owner = "jmcentire";
            repo = "signet-eval";
            rev = "53aa4acbe3cdbae965aab32bfdd04bfa703bf99b"; # tag v3.13.0
            hash = "sha256-1M2PaXOfHOWEwVgkuSb3of8HpinF3MGDhACVXy/Z2QU=";
          };

          cargoLock.lockFile = "${src}/Cargo.lock";

          doCheck = false;

          meta = {
            description = "Deterministic authorization for AI agent tool calls";
            homepage = "https://github.com/jmcentire/signet-eval";
            license = pkgs.lib.licenses.mit;
            platforms = pkgs.lib.platforms.all;
          };
        };

        # OpenCode — upstream's prebuilt Bun single-file binary (Apple Silicon only).
        # macOS can reject its embedded ad-hoc signature and SIGKILL it, so
        # re-sign at install time. ripgrep is not bundled upstream.
        opencode = pkgs.stdenvNoCC.mkDerivation rec {
          pname = "opencode";
          # Test the web UI on a phone before bumping: 2.6.7 never finished loading
          # on an iPhone. 2.7.0 loads.
          # Dev build: pins the unreleased upstream fix for the iOS Safari
          # IndexedDB save failure (anomalyco/opencode#77166, fixed by #77169
          # on dev, 2026-12-29). v2.7.0 predates it. Move back to a stable
          # release as soon as one ships containing that fix.
          version = "0.0.0-dev-1651";

          src = pkgs.fetchurl {
            url = "https://registry.npmjs.org/@opencode/cli-darwin-arm64/-/cli-darwin-arm64-${version}.tgz";
            hash = "sha256-fbwZgEURMlHUc2l1bJ8p3PdLi2fAbzJurAueU1O6QcA=";
          };

          sourceRoot = "package";
          nativeBuildInputs = [ pkgs.makeWrapper ];

          installPhase = ''
            runHook preInstall
            install -Dm755 bin/opencode "$out/libexec/opencode/opencode"
            /usr/bin/codesign --force --sign - "$out/libexec/opencode/opencode"
            makeWrapper "$out/libexec/opencode/opencode" "$out/bin/opencode" \
              --suffix PATH : ${pkgs.lib.makeBinPath [ pkgs.ripgrep ]}
            runHook postInstall
          '';

          meta = {
            description = "OpenCode AI coding agent (opencode)";
            homepage = "https://github.com/anomalyco/opencode";
            license = pkgs.lib.licenses.mit;
            mainProgram = "opencode";
            platforms = [ "aarch64-darwin" ];
          };
        };

        # Splash — local inference engine (upstream's prebuilt runtime, Apple
        # Silicon only; needs macOS 26.4 or later). Ships its own Python.
        splash = pkgs.stdenvNoCC.mkDerivation rec {
          pname = "splash";
          version = "1.9.3";

          src = pkgs.fetchurl {
            url = "https://github.com/incoai/splash/releases/download/${version}/splash-${version}-arm64-macos26.tar.gz";
            hash = "sha256-1q8h7bJpKQsobCcLHl+ehmVh9JxW62X34V4+1tGxl1Y=";
          };

          nativeBuildInputs = [ pkgs.makeWrapper ];
          dontBuild = true;
          # Stripping or rewriting install names would invalidate upstream's code
          # signatures, and llguidance's header has no room for a longer name.
          dontFixup = true;

          # Same entry point as upstream's Homebrew formula.
          installPhase = ''
            runHook preInstall
            mkdir -p "$out/libexec/splash"
            cp -R . "$out/libexec/splash/"
            makeWrapper "$out/libexec/splash/python/bin/python3" "$out/bin/splash" \
              --add-flags "-s -u $out/libexec/splash/install/launcher.py"
            runHook postInstall
          '';

          doInstallCheck = true;
          installCheckPhase = ''
            HOME="$TMPDIR" "$out/bin/splash" --version | grep -F "${version}"
          '';

          meta = {
            description = "Local inference engine for Apple silicon (splash)";
            homepage = "https://github.com/incoai/splash";
            license = pkgs.lib.licenses.asl20;
            mainProgram = "splash";
            platforms = [ "aarch64-darwin" ];
          };
        };

        # Cloudflare API CLI — plain npm tarball (no node_modules), so a
        # fetchurl install plus a node wrapper is enough; no buildNpmPackage.
        cf = pkgs.stdenvNoCC.mkDerivation rec {
          pname = "cf";
          version = "1.4.0";

          src = pkgs.fetchurl {
            url = "https://registry.npmjs.org/cf/-/cf-${version}.tgz";
            hash = "sha256-p6L2TgBDV1qV2EPoQ6TQnSOiFoUt3C/1EjODcz6pDsU=";
          };

          sourceRoot = "package";
          nativeBuildInputs = [ pkgs.makeWrapper ];
          dontBuild = true;

          installPhase = ''
            runHook preInstall
            install -Dm755 bin/cf "$out/libexec/cf/bin/cf"
            install -Dm644 package.json "$out/libexec/cf/package.json"
            cp -R dist "$out/libexec/cf/dist"
            makeWrapper ${pkgs.nodejs_22}/bin/node "$out/bin/cf" \
              --prefix PATH : ${pkgs.nodejs_22}/bin \
              --add-flags "$out/libexec/cf/bin/cf"
            runHook postInstall
          '';

          doInstallCheck = true;
          installCheckPhase = ''
            HOME="$TMPDIR" "$out/bin/cf" --version | grep -F "${version}"
          '';

          meta = {
            description = "Cloudflare API CLI (cf)";
            homepage = "https://github.com/cloudflare/cf";
            license = with pkgs.lib.licenses; [ mit asl20 ];
            mainProgram = "cf";
            platforms = pkgs.lib.platforms.unix;
          };
        };

        perSystemPackages = {
          # One derivation provides both kin and kin-mcp.
          kindex = kindex-pkg;
          kindex-mcp = kindex-pkg;
          gitnexus = gitnexus;
          inherit sim advocate meditate pact;
          inherit signet-eval;
          kin-embed = kin-embed;
          cf = cf;
          # Passwordless proxy in front of the OpenCode server (see Caddyfile).
          caddy = pkgs.caddy;
        } // pkgs.lib.optionalAttrs (system == "aarch64-darwin") {
          inherit opencode splash;
        };

        # One install bundle for `nix profile add .#env`: the bin/ launchers
        # exec these programs from ~/.nix-profile/bin, so the profile owns
        # installation. Deliberately excludes the kindex-mcp attribute: it is
        # the same derivation as kindex and would collide on its four programs.
        # Includes opencode and splash, which are Apple Silicon only, so the
        # bundle is exposed only there.
        env = pkgs.symlinkJoin {
          name = "opencode-config-env";
          # Explicit references: a bare `kindex` under a `with` silently
          # resolves to the flake input source tree instead of the package.
          paths = [
            perSystemPackages.advocate
            perSystemPackages.caddy
            perSystemPackages.cf
            perSystemPackages.gitnexus
            perSystemPackages.kin-embed
            perSystemPackages.kindex
            perSystemPackages.meditate
            perSystemPackages.opencode
            perSystemPackages.pact
            perSystemPackages.signet-eval
            perSystemPackages.sim
            perSystemPackages.splash
          ];
        };
      in
      {
        packages = perSystemPackages // {
          everything = pkgs.releaseTools.aggregate {
            name = "agent-tooling";
            constituents = builtins.attrValues perSystemPackages;
          };
        } // pkgs.lib.optionalAttrs (system == "aarch64-darwin") {
          inherit env;
        };
      });
}
