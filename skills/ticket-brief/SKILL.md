---
name: ticket-brief
description: Turn a GitHub issue into a saved, build-ready brief with settled product decisions, claims checked against the code and live systems (Sentry plus whatever the project provides), and approved acceptance criteria. Use only when the user explicitly asks to brief, prep, or spec an issue or ticket before building it. Not for implementing, planning file edits, reviewing a PR, or writing a subagent dispatch (that is worker-brief).
---

# ticket-brief: settle the ticket before the build

Orchestrator only. The build separates its inputs: test sees the criteria,
implement sees behavior, and neither sees the other's notes. An ambiguity left
here becomes a SPEC failure or an extra correction round. Settle the product
questions now, save the brief, and stop. Do not write code, dispatch test or
implement, create issues, or edit the issue.

Input: a GitHub issue number or URL, or a plain description when no issue
exists. If the issue cannot be opened, ask the user to paste it; never
reconstruct one from its title. Below, `<issue-key>` is `<repo>-<number>`, or a short
slug when there is no issue.

**Failures are findings.** A failed, denied, truncated, or partial call is
never an empty result. Retry a read once. Then record what failed under
Sources and every claim that rested on it under Unverified. Leave credentials
and customer data out of the brief.

## 1. Base

- Name the repo this brief is about. The default is the current checkout, and
  every command below reads that repo. When the ask names a different project,
  read the ticket with `gh issue view <N> -R <owner>/<repo>` and
  `gh search ... --repo <owner>/<repo>`, but check code claims only in a
  checkout of that project. No checkout means no code claims: say so and put
  them under Unverified. Never read code from one repo to brief another.
- Find the remote default branch, called `<default>` below:
  `git symbolic-ref --short refs/remotes/origin/HEAD`; if unset,
  `git ls-remote --symref origin HEAD`. It may not be `main`.
- Run `git fetch origin`. If it fails, date the ref you are reading. Record the
  short SHA of `origin/<default>`.
- Read code from that ref, never the working tree:
  `git grep -n <pattern> origin/<default> -- <dir>` and
  `git show origin/<default>:<path>`. GitNexus may index an older commit: use
  it to locate, then confirm on the ref.
- Look for existing work: an open PR, a branch, a worktree, or an earlier file
  in the briefs folder. If one exists, tell the user before continuing.

## 2. Sources

- Read the issue in full with `gh issue view <N> --comments`, plus its linked
  PRs, parent issue, and blockers. Search open issues and PRs (`gh search
  issues`, `gh search prs`) for the files and functions involved. Load
  `github-gh` for the mechanics.
- If the issue links a Sentry issue or event, read it live.
- Recorded decisions: contradicting one is the costliest mistake here.
  1. `kindex_list_nodes` with `node_type=decision`, `tags=<issue-key>`, and
     `limit=200`; repeat for the parent and each blocker. This is exhaustive.
     `kindex_search` ranks results and can drop some.
  2. One `kindex_search` on the key terms.
  3. `kindex_show` each decision found, and its direct links.

  An empty result means nothing is recorded in this graph, not that nothing
  was decided. Check comments and PRs too.
- Read the repo's AGENTS.md and any docs covering the area.

## 3. Check the claims

List every claim the issue makes about the system: callers, data shapes,
current behavior, names, sizes. Dispatch scout with one question each, **one
dispatch per turn**, via `worker-brief`. Name `origin/<default>` in every
brief and ask for `path:line` evidence.

Code shows what should happen; live systems show what does. Workers cannot
reach these, so query them yourself, for aggregates and small samples only:

- **Sentry** (load `sentry-mcp-usage`): whether the error is real and current,
  how often, how many users, first and last seen, which release and
  environment, and span timings for performance claims.
- **Every other system the ticket touches at runtime** — database, deploys,
  queues, flags: the project names these and the tooling that reaches them,
  not this skill. Check its AGENTS.md, its dev shell or package manifest, and
  its docs for the CLIs, MCP tools, and connection routes it provides; they
  usually exist only inside that project's environment. Load
  `postgres-schema-first` before any SQL. Read what it gives you: schema and
  constraints, row counts, null and duplicate rates, applied migrations,
  deployed release and config, secret names, recent logs. Confirm which
  environment you are connected to and cite it.

Read-only: `SELECT` and inspect subcommands only. Never run a command that
changes state, and never a shell, proxy, or deploy into an environment. A log
window covers minutes, so absence there proves nothing; use Sentry for history.

If the project gives you no route to a system, or a source is missing or not
signed in, say so and use Unverified. Do not hunt for credentials or another
route in. Report counts and shapes, never customer rows, emails, or tokens.

- Each claim ends with a citation (`path:line`, or the query, its environment,
  and the date), or goes under Unverified with what would settle it.
- Check each stated precondition (blocker merged, migration applied, release
  deployed, secret set, flag on) against live evidence, not issue status. Mark it
  passed, failed, or unverified.
- If the code disproves the issue and that changes scope or behavior, it is a
  question for step 4. If not, it is an issue correction.
- **Outside readers.** For each name the change adds, renames, or removes that
  something outside this repo's types and tests could read, name who defines it
  and who reads it:
  - Database objects the app exposes: tables, columns, functions, and
    row-level security policies. Clients can query exposed schemas directly,
    so already-shipped apps count as readers. Check views, triggers,
    functions, and edge functions in the database too.
  - Environment variables and secrets: the project's deploy config, its secret
    store, and CI workflows.
  - Endpoints, payload fields, webhooks, health-check paths, and ports.
  - Sentry tags, transaction names, and error titles or fingerprints, which
    alerts, saved searches, and issue grouping rely on. If you cannot list the
    alert rules, mark them unverified and ask the user.

  Use `gh search code` for other repos. A partial search never proves there is
  no reader.

## 4. Questions

Sort them first:

- **Product**: anything a caller, user, or operator can observe. Ask.
- **Implementation**: how the code gets there. Do not ask; record a constraint
  only if one matters.
- **Already decided**: cite the decision. If this ticket must differ, ask, and
  cite what it contradicts.

Ask through the question tool, dependencies first, recommended option first,
each question understandable on its own. Push on vague words: "same" (values,
order, null versus missing?), "fast" (how fast, measured how?), "all" (which
callers?), "handle errors" (which errors, what response?).

If the user defers or does not answer, apply your recommendation, mark each
line that rests on it `(Q<n>, ASSUMED)`, and keep the brief a DRAFT.

If the work needs a new service or design sign-off from others, say so and
stop: it needs a design doc, not a brief.

## 5. Write the brief

Save to `~/.local/state/opencode/briefs/<issue-key>.md`. Create it with
`write`, which also creates the missing folders; `edit` refuses an empty
`oldString` and cannot create a file. If the file already exists, read it
first, then update it with `edit`; do not discard answers it already records.
If saving fails, put the brief in your reply and say why.

Keep it short. Omit empty sections except Status, Criteria, Keep, and Risk.

```
# <issue-key>: <one-line goal>
Status: DRAFT (open: <Q numbers, failed or unverified preconditions>) | READY (approved by user, <date>)
Repo: <repo>   Base: <default> @ <short sha>   Branch: <name or none yet>
Sources: <issue URL, PRs, docs, Kindex IDs, Sentry issues, live-system queries with environment and date; anything that failed or was partial>

## Goal
<why, and current behavior with path:line and live numbers>

## Acceptance criteria
### Criteria
- AC1: <observable behavior: input, result, error cases>. Proof: <command or observation>
### Keep
- K1: <existing behavior>. Consumers: <who relies on it>. Proof: <how it is checked>
### Risk
<critical | standard | cosmetic>: <reason>

## Scope
Only: <what changes>. Out: <what does not, and where it goes instead>

## Preconditions
- <gate>: <passed | failed | unverified> (<evidence, date>)

## Decided
- <decision> (source: who, where, when)

## Open questions
1. <question>. Recommended: <x>. Assumed until answered: <x>

## Issue corrections
- <issue says> -> <code shows> (<path:line>)

## Unverified
- <claim>: needs <access or person>

## Outside readers
- <name>: defined at <path:line>, read by <where> | no reader found in <what was searched>

## For implement
- <constraint, pattern to follow, files involved>

## For test
- <existing tests, seams, fixtures, commands>

## After the PR
- <migration and deploy order, secrets to set, what to watch in Sentry, issue updates>
```

- **Criteria describe behavior**, not code structure. Proof names a kind of
  check or an existing project command; never name a test file or an assertion.
- **For implement never mentions tests**: no spec names, paths, fixtures, or
  expected assertions. Those go under For test. This is what keeps the two
  roles independent.
- **Risk** uses the orchestrator's definition; unsure means critical. A name
  with a confirmed or unverified outside reader is an external effect, so it is
  critical unless a Keep line pins it unchanged.

## 6. Approve and stop

READY needs all of these: no open question, every precondition passed, the
Kindex decision lookup completed, the file saved, and the user's approval.
Show Criteria, Keep, and Risk verbatim, name anything under Unverified, and ask
for approval through the question tool. An assumed answer is not an approval.

Then record each product decision the user confirmed as a Kindex `decision`
tagged with `<issue-key>`. Search first; never record an assumption.

End with the path, any issue updates the brief implies (offer them, do not
make them), and either what is still open or:

`Implement the ticket brief at ~/.local/state/opencode/briefs/<issue-key>.md`

Recommend running that in a new session, so the build starts with clean
context.
