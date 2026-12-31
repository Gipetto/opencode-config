# OpenCode setup

A local-first OpenCode configuration. All models run on omlx, a local MLX
inference server (`http://127.0.0.1:8000/v1`); no cloud model providers are
in active use. The setup drives a multi-agent workflow: an orchestrator
delegates to planning, test, implementation, verification, proportionality,
review, critic, and refute agents, and the user ratifies acceptance criteria
for critical work and approves anything destructive.

Every agent runs the same model, so agents share blind spots. Independence
comes only from what each agent may see: tests are written from the acceptance
criteria before the implementation exists, the implementer never sees the
tests, and reviewers get the artifact and contract but not the reasoning behind
it. Reports and PRs say so instead of claiming independent verification.

## Models

The `omlx` provider (OpenAI-compatible, local) defines the Qwen 3.8
Flash-Next models (oQ4e and oQ4h, 256k context), the Qwen 3.6 35B A3B MoE
(oQ4e, 150k context with 32k/64k variants), the Jundot Qwen 3.8 27B oQ8e MTP
(150k context), and NemoChonk Nano 95B A7B Preview. The primary model is
`omlx/Qwen3.8-Flash-Next-oQ4h-mtp`; `single-h` and `single-e` are single-model
profiles for oQ4h and oQ4e, `single-gguf` is the GGUF/Splash single-model
profile for the same model, `nemo` is a single-model profile for NemoChonk,
and `split` uses oQ4e for most agents with the 27B oQ8e for scout/verify.
`opencode.json`'s top-level `model` is the fallback used when a profile sets
no `model:` key. `default_agent` is `orchestrator` and `subagent_depth` is 1,
so subagents do not spawn further subagents.
`compaction.background` is off: OpenCode would otherwise write the summary while
the agent is still working, and a second concurrent request turns off oMLX's
speculative decoding.

`profiles.yaml` maps agents to models per profile. `PROFILE=split make render`
writes the gitignored `opencode.profile.local.json` and reloads the server;
`bin/opencoded` points `OPENCODE_CONFIG` at that file. Agent frontmatter is
applied after it, so a `model:` line there wins over the profile; the agent
files keep theirs commented out. Without the rendered file, every agent runs
the default `model` with no variant, so render `single-h` at minimum. A profile can also
set the default `model` and built-in agents such as `compaction`; `nemo`
moves all of them to NemoChonk Nano 95B.

## Agent roster

| Agent | Mode | Role | Steps | Permission posture |
| --- | --- | --- | --- | --- |
| orchestrator | primary | Plans, delegates, gathers context. Edits nothing but ticket briefs; dispatches one subagent at a time. | 500 | edit/write/patch deny except `~/.local/state/opencode/briefs/`; kindex and gitnexus allow |
| plan | primary | Analyzes the codebase and proposes a stepwise plan with draft acceptance criteria. | 20 | edit deny; bash deny-by-default with read-only allowlist (git log/diff/show/status, grep, rg, head, tail, wc) |
| test | subagent | Writes ACCEPTANCE.md and tests from the acceptance criteria before implementation; reports each test red for a named reason. | 30 | edit limited to ACCEPTANCE.md and test-file globs; bash test runners, read-only git, rg |
| implement | subagent | Applies a decided change to the exact files named in its brief. Never writes or opens tests. | 25 | edit allow except ACCEPTANCE.md and test-file globs; bash typecheck/lint/build and read-only git only; postgres and sentry deny |
| verify | subagent | Runs tests, builds, and linters named in the brief; reports which tests went red before, green now. Never fixes anything. | 20 | edit/write deny; bash allowlist (pytest, make test/check, tsc, mypy, ruff, eslint, prettier --check, read-only git) with `gh *` deny and everything else deny |
| scout | subagent | Read-only codebase search via kindex, gitnexus, then grep. Returns path:line findings. | 12 | edit/write/bash deny; kindex and gitnexus allow |
| proportionality | subagent | Proportionality gate: judges a verified diff against ticket/ACCEPTANCE.md for size, shape, and test quality; rules R1–R7; constant single-home (R7) with confidence routing (BLOCK=high only, CLARIFY halts to the human); never edits. | uncapped | edit/write deny; bash git diff/log/show allow with sha-verification rule; everything else deny; temperature 0.2 for judgment consistency |
| review | subagent | Final gate: traces the committed SHA against ACCEPTANCE.md; STALE, INCOMPLETE, FAIL, HUMAN_REVIEW_REQUIRED (critical), or PASS. | 35 | edit/write deny; bash read-only allowlist (git diff/show/log/status, grep, rg, head, tail, wc, sort, uniq) |
| critic | subagent | Adversarial reviewer for plans and clean critical results; can apply a persona skill. Temperature from the server default for varied samples. | 20 | edit deny; bash `sim`, read-only git, rg |
| refute | subagent | Tries to disprove each review or critic finding in a fresh context; only survivors go back to implement. | 20 | edit deny; bash read-only git, rg |
| eval-coder | subagent | Recreates a deliberately deleted factory module in an isolated evaluation workspace so the hidden tests pass. | 50 | edit/write/patch deny by default; allowed in ./** and /Users/shawn/Projects/model-eval/workspaces/**; shell limited to pytest/rg/grep/ls/cat/head/tail/wc/sort/uniq/pwd and read-only git; no subagents |
| wt-cleanup | subagent | Weekly worktree cleanup: removes merged/closed worktrees safely via Worktrunk, reports the rest. | 60 | edit and subagent deny; shell deny-by-default with an allowlist (`wt list`, `wt remove <branch>` without flags, `git worktree prune`, read-only ls/jq/gh/git) |

## Workflow

Optional first step: ask the orchestrator to brief a GitHub issue. The
`ticket-brief` skill checks it against the code, Sentry, and the live systems
the project provides, settles product questions, and saves an approved brief under `~/.local/state/opencode/briefs/`. A new session can
then implement from it without asking for the same approval again. Only the
orchestrator and plan may open that folder without a prompt, because a brief
holds test notes that implement must not see.

1. A user request lands on the orchestrator, which orients via kindex and
   gitnexus (scout only when those come up empty).
2. plan produces a stepwise plan with draft acceptance criteria, the
   properties the change must keep (with their consumers), and a risk class
   (critical, standard, cosmetic; unclassified counts as critical).
3. Fast lane — cosmetic, or standard under ~50 lines in one file with no new
   interface, dependency, or config knob: implement, commit, verify on the
   SHA. The report states "roles collapsed; oracle independence unproven".
   A diff that outgrows those limits is promoted to the full lane.
4. Full lane — for critical work or a real open question, the orchestrator
   presents the criteria verbatim via the question tool and waits for
   ratification; otherwise it records its interpretation and proceeds.
   Critical plans also get two critic runs, filtered through refute.
5. test writes ACCEPTANCE.md and the tests from the criteria, runs them, and
   reports each one red for its stated reason. Amendments replace the old
   wording instead of appending beside it.
6. implement builds the behavior from the brief without seeing the tests.
7. The orchestrator commits the candidate so every later step judges a fixed
   SHA.
8. verify confirms HEAD is that SHA with a clean tree, runs the tests and repo
   checks (red before, green now is the evidence), and classifies each failure
   as CODE (to implement, as behavior and location), TEST (to test), or SPEC
   (to the user or an ACCEPTANCE.md amendment).
9. Critical work gets a mutation check: a declared mutant per criterion is
   applied in a throwaway worktree, and its named test must turn red.
10. proportionality gates every full-lane changeset. BLOCK routes its items
    verbatim back to implement (max two cycles); CLARIFY surfaces its
    questions verbatim to the user.
11. review traces the committed SHA against ACCEPTANCE.md and returns STALE,
    INCOMPLETE, FAIL, HUMAN_REVIEW_REQUIRED, or PASS, first match wins. FAIL
    findings pass through refute first; only survivors return to implement.
    Critical work ends in HUMAN_REVIEW_REQUIRED: the user sees the evidence
    and decides. A clean critical review also gets one critic run.
12. After three correction rounds on one issue the orchestrator reassesses,
    and escalates to the user by the fourth.
13. The final report rates each criterion verified, falsified, gap, or
    unverifiable.
14. Pushes go through `git pbs`; gh mutations prompt.

## MCP servers

- **gitnexus** — code knowledge graph: impact analysis, execution-flow
  queries, change detection.

kindex and gitnexus ship about 37k tokens of tool schemas between them, so each
agent's frontmatter denies `kindex*` and `gitnexus*` and re-allows only the
tools that role uses. Every worker keeps `kindex_show` for nodes a brief cites.
- **kindex** — persistent knowledge graph for durable memory across sessions.
- **sentry** — remote server (OAuth) for error and issue triage.
- **svelte** — official Svelte 5 / SvelteKit documentation and autofixer.

## Plugins

`plugins/kindex-compaction/` journals complete serialized session messages
before compaction under `${XDG_STATE_HOME:-~/.local/state}/opencode/kindex-compaction/`.
The journal is private to the user (0700 directory, 0600 files) and retains
source text across restarts and compactions. It has no automatic expiry because
`kin compact-hook` does not confirm that every extracted candidate was saved.
The plugin marks successful process exits as unconfirmed, keeps that source,
and does not retry it automatically. Explicit process failures remain pending
for a later attempt; partial writes can create duplicate candidates on retry.
This protects the source text, but it cannot guarantee Kindex extraction or
exactly-once delivery. Review journal size and remove files only when their
source is no longer needed.

## Permissions

Top-level `gh` reads (view, list, diff, checks, runs, searches) are allowed;
gh mutations outside `gh pr` and `gh issue`, and everything else matching `gh*`,
require approval. `gh pr merge` is denied: agents never merge. `git push` and its aliases are denied globally; only the
orchestrator may push, through `git pbs`, and never to main. Secrets live in `secrets/` and are
referenced with `{file:}` interpolation; the directory is gitignored and its
contents are never printed. Repetition protection is native and strict:
doom_loop (same tool call 3x with identical input) is denied, not prompted, so
unattended runs block spinners instead of stalling on approvals—while
paraphrase-level thrashing remains guarded only by worker step budgets and the
kindex checkpoint discipline.

Repo-specific verification commands belong in `<repo>/.opencode/opencode.json`
under `agents.verify.permissions`, which merges with the global rules in
`agents/verify.md` (measured v2.2.5). Repos with non-standard script names
(e.g. quizstreak's `sync`) must declare them there.

## Skills

Available skills: commit, common-footguns, deps-refresh, github-gh,
gitnexus-cli, gitnexus-debugging, gitnexus-exploring, gitnexus-guide,
gitnexus-impact-analysis, gitnexus-pr-review, gitnexus-refactoring, html-to-pdf,
kindex-candidate-acceptance, merge, omlx-gist-sync, open-pr,
postgres-schema-first, pr-description-what-why, rebase, safari-safaridriver,
security-audit, sentry-mcp-usage, ticket-brief, worker-brief, and worktree.

Persona review skills (ask-jeremy, ask-devon, ask-shawn) are personal and live
in private repositories, so this public repo never tracks them. List their
absolute directories, one per line, in the gitignored `personal-skills.local`
and run `make personal-skills` to symlink them into `skills/`. The critic agent
applies them when a brief names one. ask-jeremy runs the vendored `sim` CLI,
which talks to the same resident model; `bin/sim` leaves `GENERALIST_MODEL`
unset to skip a routing call that critique never needs.

Portable
`SKILL.md` skills shared across tools live in `~/.agents/skills`;
tool-specific ones live in `~/.config/opencode/skills`.

## AGENTS.md

`AGENTS.md` carries only what every agent needs: communication style,
advisory-vs-implementation behavior, code and shell conventions, kindex and
GitNexus basics, and worker limits. Everything else lives with the agent or
skill that uses it, so workers on the local model do not carry it:

- `agents/orchestrator.md` — delegation, the workflow, risk classes, the
  proportionality gate, ACCEPTANCE.md handling, commits, pushes, PRs, GitNexus
  `detect_changes`, and the Kindex write workflow.
- `agents/plan.md` — the Kindex write workflow (plan also writes).
- `agents/test.md` — test-writing rules.
- `kindex-policy.md` — injected into every agent by the kindex-memory plugin;
  read-side rules only.
- Skills: `github-gh` (ready-not-draft PRs, review threads, CI),
  `pr-description-what-why`, `commit` (no trailers), `rebase`.

## Repo

This directory is a git repository (Gipetto/opencode-config). Changes are
committed deliberately, not automatically.

## Vendored tooling

This repo is a Nix flake that vendors the agent tooling. Layout:

- `flake.nix` — pins and builds the packages: `kindex` (bin `kin`),
  `kindex-mcp` (same derivation, bin `kin-mcp`), `kin-embed`, `gitnexus`,
  `sim`, `advocate`, `meditate`, `pact`, `signet-eval`, `caddy`, `cf`,
  `opencode` and `splash` (both Apple Silicon only). The
  `opencoded` and `oc` launchers wrap `bin/opencode` and are not flake packages.
- `patches/` — patches applied to vendored builds (e.g. the kindex
  provider-default wrapper patch).
- `bin/` — one launcher script per command. Each launcher resolves its own
  real path (so it works via a `~/.local/bin` symlink), builds from this
  repo's flake (`nix build --no-link --print-out-paths "$REPO#<pkg>"`), and
  execs the binary.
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
`nix` must also be on `PATH` (every launcher calls `nix build`); on this
machine it lives at `/nix/var/nix/profiles/default/bin`, not
`~/.nix-profile/bin`.

On a fresh machine:

```sh
git clone <this repo> ~/.config/opencode
~/.config/opencode/install.sh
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
  `rev` (`flake.nix:25`), then rebuild with `nix build '.#gitnexus'`: the
  build reports the new source hash to paste into `hash` (`flake.nix:26`),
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

Then rebuild (`nix build '.#<pkg>'`) and re-run `./install.sh`. All fetches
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
its own — it derives the package names from the flake at parse time. On a
fresh machine, `make init` checks, pre-warms, and links (`install.sh`). After
any flake or pin change, `make update` bumps inputs and pre-warms builds.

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

Prerequisite: the flake and experimental Nix CLI must be enabled, since every
launcher and every step below runs `nix build`; on a stock Nix install these
commands fail until `nix-command` and `flakes` are turned on.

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
