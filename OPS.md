# Operations

## Vendored tooling

This repo is a Nix flake that vendors the agent tooling. Layout:

- `flake.nix` — pins and builds the packages: `kindex` (bin `kin`),
  `kindex-mcp` (same derivation, bin `kin-mcp`), `kin-embed`, `gitnexus`,
  `sim`, `advocate`, `meditate`, `pact`, `signet-eval`, `caddy`, `cf`,
  `opencode` and `splash` (both Apple Silicon only), plus `env`
  (Apple Silicon only) — a bundle of every launcher-facing program,
  installed with `nix profile add .#env`. The
  `opencoded` and `oc` launchers drive `opencode` and are not flake packages.
- `patches/` — patches applied to vendored builds (e.g. the kindex
  provider-default wrapper patch).
- `bin/` — one launcher script per command. Each launcher resolves its own
  real path (so it works via a `~/.local/bin` symlink) and execs the binary
  installed at `$HOME/.nix-profile/bin/<program>`. Nothing builds at launch
  time: installation is manual. `nix profile add .#env` installs every
  program the launchers need into `~/.nix-profile`, and `make init` /
  `make update` run it. A launcher whose binary is not installed exits and
  tells the user to run `nix profile add .#env` from the repo (the
  pin-refresh section below covers refreshing an already-installed bundle).
- `install.sh` — symlinks the launchers into `~/.local/bin`.
  Idempotent; safe to re-run.
- `uninstall.sh` — removes the links in `~/.local/bin` that point into this
  repo's `bin/`, and nothing else.

`patches/kindex-wrapper-provider-default.patch` repoints kindex's config
defaults at a local endpoint: in `src/kindex/config.py` it adds
`_DEFAULT_LLM_PROVIDER = os.environ.get("LOCAL_LLM_PROVIDER", "anthropic")`
just above the config classes and makes `LLMConfig`'s `provider`, `model`,
and `api_key_env` defaults (plus `EmbeddingConfig`'s `provider`) derive from
it, so `LOCAL_LLM_PROVIDER=openai` switches kindex's defaults to
OpenAI-compatible routing. If the patch fails to apply after a kindex bump,
re-derive it: unpack the kindex source at the new rev (e.g. clone
`github.com/wandercom/kindex` at the pinned `rev`), re-apply those same
edits in the `LLMConfig`/`EmbeddingConfig` defaults region of
`src/kindex/config.py`, then regenerate with
`git diff > patches/kindex-wrapper-provider-default.patch`.

`sim` and `advocate` route through the local oMLX server at
`http://127.0.0.1:8000/v1`, authenticating with `secrets/omlx-api-key`
(git-ignored). kindex deliberately stays unpatched for local routing: kindex
0.46.0 hardcodes `api.openai.com` in `llm.py`, so an env-var base URL has no
effect there — a `LOCAL_LLM_BASE_URL` patch is tracked as deferred.

`splash` is an inference engine that oMLX starts and stops itself; it needs
macOS 26.4 or later. oMLX finds `~/.local/bin/splash` and passes its own port
and API key, so clients keep talking to oMLX. Turn it on per model in oMLX
(Model Settings → Advanced → Use external engine). Run `splash --version` once
after installing or changing the pin, so the download does not exceed oMLX's
30-second version check, then restart oMLX, which caches the version. For
manual runs `bin/splash` defaults to port 8001, because oMLX uses 8000.

`~/.local/bin` must be on `PATH`: `opencode.json` launches `kin-mcp` and
`gitnexus` as bare commands, so they must resolve through those symlinks.
`nix` must also be on `PATH` (`make init` and `make update` install the
profile bundle with it); on this
machine it lives at `/nix/var/nix/profiles/default/bin`, not
`~/.nix-profile/bin`.

On a fresh machine:

```sh
git clone <this repo> ~/.config/opencode
cd ~/.config/opencode
nix profile add .#env
./install.sh
```

Make sure `~/.local/bin` is on `PATH` in your shell profile, then verify
with `kin --version` and `gitnexus --version` outside any devshell.

To remove the launcher links, run `./uninstall.sh`.

To refresh a pin:

- Real flake inputs (`kindex`, `nixpkgs`, `flake-utils`): run
  `nix flake update <input>` (or bare `nix flake update` for all), which
  rewrites `flake.lock` itself.
- GitNexus is not a flake input: it is fetched via `fetchgit` inside its
  derivation in `flake.nix:23-27`. Resolve the commit SHA for the desired
  upstream tag at `https://github.com/abhigyanpatwari/GitNexus` with
  `git ls-remote https://github.com/abhigyanpatwari/GitNexus refs/tags/<tag>`
  (for annotated tags, use the `refs/tags/<tag>^{}` line), update the
  `rev` (`flake.nix:25`), then run `nix build '.#gitnexus'` to discover the
  hash: the build reports the new source hash to paste into `hash`
  (`flake.nix:26`),
  or compute it up front with `nix-prefetch-git`. If upstream's dependency
  lockfile changed, refresh `npmDepsHash` (`flake.nix:31`) the same way —
  the `buildNpmPackage` error names the exact command to run
  (`prefetch-npm-deps <unpacked-source>`).
- OpenCode is a prebuilt npm binary: update `version` and `hash` together in
  its derivation, taking the hash from
  `nix store prefetch-file <tarball url>`. Read the comment beside `version`
  first; it records why the pin is held.
- Splash is a prebuilt release archive: update `version` and `hash` together
  the same way, using the `splash-<version>-arm64-macos26.tar.gz` asset.

Then run `make install` (or `make update`, which runs `nix flake update`
first) to reinstall the profile bundle — a bare `nix build` does not touch
the profile, so the launchers would keep running the old binary.
`make install` runs `nix profile add .#env`, which on an already-added
element only warns and keeps the old store path, followed by
`nix profile upgrade --regex '.*#env'`, which does the actual refresh, then
`./install.sh`. All fetches
— flake inputs and the in-derivation GitNexus recipe alike — go over public
HTTPS; none requires SSH access.

## Server and proxy

`opencoded` runs two processes and stops both if either exits:

| Port | Process | Reachable from | Login |
| --- | --- | --- | --- |
| 4096 | `opencode serve` | this machine | `secrets/opencode-server-password` |
| 14096 | Caddy (`Caddyfile`) | any network this machine is on | none |

Browse to `http://<host>:14096`. Caddy adds the password to each request, so
**anyone who can reach port 14096 can run commands on this machine**. Use it
only on networks you trust.

Caddy refuses requests sent by other websites, and host names other than an IP
address, `localhost`, or this machine's own name (in any domain). To allow
another name, set `OPENCODE_PROXY_HOSTS` when starting `opencoded`.

## Makefile

`Makefile` is a thin convenience layer over the flake with no package list of
its own — the `env` bundle in `flake.nix` is the single list of programs. On a
fresh machine, `make init` checks, installs the profile bundle
(`nix profile add .#env`), and links (`install.sh`). After any flake or pin
change, `make update` bumps inputs and reinstalls the profile.

## Local embeddings

kindex can compute its own vectors with the `local` embedding provider, so
semantic search needs no Voyage or OpenAI key. The `local` provider calls
`sentence-transformers` inside kindex's own python process; `kindex-pkg`
already ships that dependency. kindex never downloads the model itself, and
it loads it by name with `local_files_only=True`, so the model must already be
in the Hugging Face cache. `kin-embed` does that one step, and resets a store
whose vectors were built by a different model.

Add this block to `~/.config/kindex/kin.yaml` and to
`~/.config/kindex/opencode.yaml`. This repo does not manage those files;
`kin-embed fetch` prints the same block and never edits them.

```yaml
embedding:
  provider: local
  model: Qwen/Qwen3-Embedding-0.6B
  dimensions: 1024
  strategy: single
```

Prerequisite: the flake and experimental Nix CLI must be enabled, since
the `nix profile add .#env` install step needs them; on a stock Nix install this
command fails until `nix-command` and `flakes` are turned on.

Steps, in order:

1. `./install.sh`. The first `kin` run builds the new closure, which is the
   slow step.
2. `kin-embed fetch`. This downloads `Qwen/Qwen3-Embedding-0.6B` into the
   Hugging Face cache on the default branch, with no pinned revision, so the
   `main` ref that kindex resolves exists. Safe to re-run.
3. Add the `embedding:` block above to BOTH `~/.config/kindex/kin.yaml` and
   `~/.config/kindex/opencode.yaml`, with the same block text in each. The
   nightly runs `kin cron --config ~/.config/kindex/opencode.yaml`
   (`bin/kindex-nightly:9,35`) and `--config` bypasses config layering, so a
   profile file does not inherit the global `kin.yaml`. Edit only one and the
   nightly keeps the other's provider.
4. Stop every kindex process: `kin-mcp`, the daemon, and agent sessions. Then,
   for each database that already has vectors, run `kin-embed reset` on it, for
   example `kin-embed reset ~/.kindex/kindex.db`. Run it once per profile
   `data_dir` as well. Each run prints the stored fingerprint, takes a backup
   next to the database, and drops only the derived vector tables; it exits 0
   without changing anything when a database has no vector tables at all.
   Run this only after step 3: a reset while the config still names the old
   provider restarts kindex and rebuilds the vector index under that old
   identity, so the later config edit then produces exactly the fingerprint
   mismatch this tool exists to avoid.
5. `kin embed reindex -v`. Re-embedding a few thousand nodes takes minutes.
   Semantic search is unavailable while it runs; keyword search still works.
6. Verify: `kin embed plan --stale` reports 0 nodes, and a `kin search` for a
   node you know returns that node.
7. Run `kin cron` once against a `.backup` copy of a store before letting the
   nightly run it against the live one. This branch carries the timezone patch
   that lets `kin cron` complete; earlier nightlies aborted before pruning, so
   the first successful run rewrites node weights and archives low-weight
   orphans in bulk.

`kin-embed reset` refuses to run while another connection holds the database
open, and it also reports a live `kin-mcp` process as a refusal reason. The
refusal happens before the backup and before any drop.

Disk cost: about 1.2 GB for the model cache in the Hugging Face cache
directory, and about 2.3 GB for the torch closure in the Nix store. The torch
closure is shared between `kindex` and `kin-embed`.

The nightly launchd job must keep using the default Hugging Face cache: set no
`HF_HOME` override anywhere, including `launchd/com.kindex.nightly.plist`.
Otherwise the nightly resolves a different cache than `kin-embed fetch` writes
and needs network.

To undo: stop kindex, restore the backup that `kin-embed reset` printed, AND
revert the `embedding:` block in BOTH `~/.config/kindex/kin.yaml` and
`~/.config/kindex/opencode.yaml` (remove it, or set the old provider back) so
the two files match again. Revert only one and the nightly still runs the other
under `--config`, which bypasses layering. Do only one of the two steps and the
store's vectors and its stored fingerprint disagree, which makes kindex disable
vector search and print "Embedding fingerprint mismatch".
