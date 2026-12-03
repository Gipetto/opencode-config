---
name: worker-brief
description: Write the dispatch brief for any subagent or worker session — research, implementation, test, verification, review, or permission probes. Use this skill whenever composing a prompt for a spawned subagent, worker, or reviewer, before re-dispatching a failed worker, or when a task needs delegation instead of inline execution.
---

# worker-brief: the contract a worker starts with

A worker session begins with fresh context: the brief is the only context it
has. A thin brief produces a worker that re-derives the setup, touches what it
should not, or reports nothing usable. Assemble every brief from the skeleton
below; the role templates add only what differs.

## Skeleton (every brief)

1. **Preamble:** `You are a subagent spawned by another session.`
2. **Goal line:** `Goal: <one sentence naming the outcome>` — the worker's
   stop condition.
3. **Setup block:** absolute repo path; branch and its state (`already checked
   out, clean` / `create from origin/main`); anything already done that the
   worker must not repeat.
4. **Exact work:** numbered steps or exact edits. "Exact" means a file path and
   the change, not an intention.
5. **Constraints:** forbidden actions, stated positively — `no edits, no
   commits, no push, do not switch branches, do not touch <paths>`.
6. **Report contract:** token cap plus the format — `Report under N tokens:
   findings with path:line, never file contents or raw output` — and what to
   do on failure (report the blocker verbatim, do not improvise around it).

Apply the repo's own AGENTS.md constraints (command wrappers, working-artifact
files like ACCEPTANCE.md) to sections 3–5; do not assume or invent them.

## Role templates

**Scout / research:** sections 1–3, 5 (`READ-ONLY research; change nothing`),
6. Name the question, not the search strategy. Cap hard (`under 350 tokens`).

**Implement:** all six sections. Section 4 carries the exact edits or the
brief's own acceptance file. Section 5 always includes `do not commit` and
`never stage ACCEPTANCE.md or acceptance/*.md`; the orchestrator commits.

**Test:** all six. Section 4 names the behavior under test and requires each
test to state the regression that turns it red. Section 5: never edit
application code; report each failure with its reason.

**Verify:** all six. Section 3 names the committed SHA to verify. Section 6
is the load-bearing part: `report PASS/FAIL per criterion with the exact
failure excerpt, the command run, and a CODE/TEST/SPEC class per failure`. Never accept a
summary without the command it came from.

**Review / proportionality gate:** all six, plus the gate header (`phase: N`,
`cycle: N`) and an authoritative changeset reference — a commit range or a
pre-dumped diff path — so the review judges code, not the implementer's
summary. Read-only; verdict first, then findings with path:line. Size a
review brief by check count — about five — not by topic, and tell the worker
to stop early and report what it covered.

**Permission / environment probe:** `Run exactly these N checks, in order, and
report each result verbatim (success/denied/error). Do not improvise
alternatives. State command, outcome, and first line of output or error.` One
check per line; nothing else in the brief.

## Re-dispatching a failed worker

A new session has no memory of the failed one. The re-dispatch brief must
restate the full skeleton plus the observed end state: `Your previous run
ended without performing the work: repo is still on <branch>, no branch
created, <file> still has <value>. Execute the original brief now, step by
step.` Never send "continue" to a fresh worker.

## Orchestrator glue on permission denials

Worker shells may deny setup commands (`git fetch`, `git checkout`, npm/nix
runs) that the orchestrator can run. When a worker reports such a denial, do
the setup step yourself and re-dispatch with the setup block updated to
"already done" — do not make the worker retry a denied command.
