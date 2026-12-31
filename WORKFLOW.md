# Workflow

## Agent roster

| Agent | Mode | Role | Steps | Permission posture |
| --- | --- | --- | --- | --- |
| orchestrator | primary | Plans, delegates, gathers context. Edits nothing but ticket briefs; dispatches one subagent at a time. | 500 | edit/write/patch deny except `~/.local/state/opencode/briefs/`; kindex and gitnexus allow |
| plan | primary | Analyzes the codebase and proposes a stepwise plan with draft acceptance criteria. | 20 | edit deny; bash deny-by-default with read-only allowlist (git log/diff/show/status, grep, rg, head, tail, wc) |
| test | subagent | Writes ACCEPTANCE.md and tests from the acceptance criteria before implementation; reports each test red for a named reason. | 30 | edit limited to ACCEPTANCE.md and test-file globs; bash test runners, read-only git, rg |
| implement | subagent | Applies a decided change to the exact files named in its brief. Never writes or opens tests. | 25 | edit allow except ACCEPTANCE.md and test-file globs; bash typecheck/lint/build, bash -n / make -n and read-only git only; postgres and sentry deny |
| verify | subagent | Runs tests, builds, and linters named in the brief; reports which tests went red before, green now. Never fixes anything. | 20 | edit/write deny; bash allowlist (pytest, make test/check, bash -n / make -n syntax checks, ./bin/* probes, tsc, mypy, ruff, eslint, prettier --check, read-only git including git ls-tree) with `gh *` deny and everything else deny |
| scout | subagent | Read-only codebase search via kindex, gitnexus, then grep. Returns path:line findings. | 12 | edit/write/bash deny; kindex and gitnexus allow |
| proportionality | subagent | Proportionality gate: judges a verified diff against ticket/ACCEPTANCE.md for size, shape, and test quality; rules R1–R7; constant single-home (R7) with confidence routing (BLOCK=high only, CLARIFY halts to the human); never edits. | uncapped | edit/write deny; bash git diff/log/show allow with sha-verification rule; everything else deny; temperature 0.2 for judgment consistency |
| review | subagent | Final gate: traces the committed SHA against ACCEPTANCE.md in two passes (contract, then attack with `[attack]` findings, both reported); STALE, INCOMPLETE, FAIL, HUMAN_REVIEW_REQUIRED (critical), or PASS. | 35 | edit/write deny; bash read-only allowlist (git diff/show/log/status, grep, rg, head, tail, wc, sort, uniq, node --test / bash -n / git rev-parse) |
| critic | subagent | Adversarial reviewer for plans and clean critical results; every finding carries a reproduction artifact (command/scenario, expected vs actual, test name) or is downgraded to an `observation:`; can apply a persona skill. Temperature from the server default for varied samples. | 20 | edit deny; bash `sim`, read-only git, rg |
| refute | subagent | Tries to disprove each review or critic finding in a fresh context; refutes only with mechanical disproof (reproducing command + exit code, or grep/line check), never prose; only survivors go back to implement. | 20 | edit deny; bash read-only git, rg |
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
3. Fast lane — deterministic rule, not a judgment: cosmetic, or (≤2 files and
   ≤15 changed lines per `git diff --stat` on the committed candidate, with no
   new dependency, interface, or config knob); never auth/token/secret/crypto/
   migration/delete-drop files. Implement, commit, verify on the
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
