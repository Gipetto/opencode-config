# kindex-compaction

OpenCode v2 plugin that continuously captures session conversation into the
Kindex knowledge graph via the `kin` CLI, and injects Kindex context back
into sessions at prime and compaction time.

## Registration

Registered in opencode.json with options:

```json
["./plugins/kindex-compaction", {
  "configPath": "../kindex/opencode.yaml",
  "env": {
    "ANTHROPIC_BASE_URL": "http://localhost:8000",
    "OMLX_KEY": "{file:secrets/omlx-key}"
  },
  "debug": true,
  "compactChunkTimeoutMs": 240000,
  "chunkTimeoutMs": 240000,
  "captureOnIdle": true,
  "captureOnCompact": false,
  "idleCooldownMs": 900000,
  "primeTokens": 1500,
  "maxFlushChunks": 16,
  "toolOutputChars": 400,
  "maxChunks": 64,
  "abandonAfterChunks": 2000
}]
```

- `configPath` is appended as `--config` to every `kin` invocation. Relative
  paths resolve against the config directory (the parent of `plugins/`), so
  this entry points at `~/.config/kindex/opencode.yaml`.
- `env` is merged into every `kin` subprocess environment (on top of the
  parent environment).
- `debug: true` logs `[kindex]` lines to stderr.
- `captureOnIdle: true` with `idleCooldownMs: 900000`: capture runs when the
  machine has been quiet for 15 minutes, at session deletion, and on a stale
  startup sweep — never while agents are working. kin calls the second oMLX
  model, and running it during a session competes with the agents for the one
  server and evicts the main model's prefix cache. The cooldown is
  machine-wide: every location shares one `.last-idle` heartbeat under the
  state root. A capture pass also re-checks that heartbeat between kin calls
  and stops early, without penalising the chunks it did not reach, as soon as
  the machine stops being quiet. `captureOnCompact: false`, so compaction injects memory but does
  not capture; chunks left pending are picked up by the next idle flush or
  sweep. Subagent sessions are captured by the idle path and by deletion.

## When it fires

| Trigger | Action |
| --- | --- |
| `context` hook (first time per session) | `kin prime --for hook --tokens 1500` (5s timeout); stdout appended to the system prompt. Disable with `prime: false` |
| `compaction` hook | `kin context --topic <first user message> --level summarized --tokens 800 --format raw` (8s timeout), appended as a final user message headed "Durable project memory from Kindex". The session's cached prime is pushed to the system prompt again, unchanged, so the compaction request keeps the session's prompt cache. With the deployed `captureOnCompact: false` it performs no capture; when capture is enabled it runs first, bounded to `interactiveLockWaitMs` and skipping on lock contention |
| `session.execution.succeeded` event | Gated capture of older turns, excluding the last 2 user turns (up to `maxChunks` chunks at `chunkTimeoutMs` each — 64 and 240s as deployed) — see the flush gate. With `idleCooldownMs` > 0 the capture is deferred behind a machine-wide cooldown: each location-matched idle writes a shared `.last-idle` heartbeat under the state root, and the local timer fires only after no location has seen an idle for the full window. The capture pass re-checks that heartbeat between kin calls and stops early if the machine stops being quiet, leaving the chunks it did not reach unpenalised. After the sessions that idled, the same flush drains every other stored journal with due pending chunks (see the journal drain). OpenCode 2.4.5 never emits `session.idle`; the `session.idle` handler is dead. |
| `session.deleted` event | Drains the stored journal via `kin compact-hook`; the journal file is removed only if the drain succeeds |
| `session.compaction.ended` event | Logged in debug mode only |
| Plugin startup | Sweeps stale journals left by other processes: up to 50, oldest first; journals older than 12h also capture recent turns, exempt from the quiet gate because this is the last chance to capture them, while journals under 12h go through the quiet gate and defer like any other background capture. Journals this process wrote are invisible to the sweep; the idle journal drain reaches them |

Events are processed only when their directory and workspace match the
configured location. Captures are serialized per session through an internal
queue.

## Journal drain

Idle events reach only the sessions that fire them, so a journal whose session
never idles would never be captured. After the idle flush drains the sessions
that idled, it drains the rest: every stored journal in this location, oldest
modified first, that holds a pending chunk past its `nextAttemptAt`. Journals
already drained in that pass are skipped, and each remaining one goes through
the same per-session queue.

- Capped at `maxChunks` chunks per pass, counted across every journal it visits.
  Chunks the pass does not reach are left untouched — no attempt count, no
  backoff.
- Yields between kin calls to the same machine-quiet gate as the idle capture: a
  fresh heartbeat stops the pass before the next kin call.
- Reads only the journal store, never a live session, so a journal is reachable
  without its session being live.
- Does not run when `idleCooldownMs` is 0: that path captures immediately on
  the idle event and writes no heartbeat.

Capture runs `kin compact-hook` with a stdin payload of
`<topic>\n\n<chunk text>`, cwd set to the project directory.

## Idle flush gate

Idle capture runs only when the journal holds a chunk in `pending` state, or
the not-yet-journaled serialized conversation has grown to at least
`minCaptureChars` (default 6000) characters. Otherwise the gate stays closed.

Serialization covers user text, assistant text, tool calls and results
(results truncated to 1500 chars), and completed compaction summaries.

## Journal layout

`<state root>/opencode/kindex-compaction/<sha256(project dir)>/<sha256(sessionID)>.json`

State root is `$XDG_STATE_HOME`, else `~/.local/state`. The directory is mode
0700 and journals are 0600. Content: `{ version: 1, session, messages:
[{ key, id, topic, source, chunks: [{ body, state, attempts, nextAttemptAt,
kinExit, kinDurationMs, kinStaged, lastAttemptAt, lastError, ... }] }] }`.

### Retention

A journal whose every chunk is terminal (`staged`, `unparseable`, `abandoned`
— nothing `pending` or `inflight`) and whose file is older than
`terminalJournalRetentionMs` (default 14 days) is moved to
`<state root>/opencode/kindex-compaction-archive/<sha256(project dir)>/`,
beside the live journal dir so the move is a same-filesystem rename. Files in
the archive older than `archiveRetentionMs` (default 90 days) are deleted.
Either window set to 0 disables that step. The pass runs after the startup
sweep's capture loop and after the idle flush's journal drain; failures are
logged and never abort the sweep. Caveat: the dedup store does not know a
journal was archived — resuming a session whose journal was archived
re-captures its old turns as near-duplicates, since the journal's dedup keys
left with the file.

Per-chunk fields written after every `kin` attempt: `kinExit` (process exit
code, null if the process could not start), `kinDurationMs` (wall time of the
attempt), `kinStaged` (nodes reported by the `# Kindex: staged N` stdout line,
null when the line is absent). To count chunk states across all journals:

```sh
find "$XDG_STATE_HOME/opencode/kindex-compaction" -name '*.json' -exec jq -r '.messages[].chunks[].state' {} + | sort | uniq -c
```

## Durability (write-ahead)

Every state transition is written to disk before the corresponding `kin` call:
temp file, write, `sync()` (fsync), atomic rename, then fsync of the parent
directory. If the process dies mid-send, the on-disk journal shows exactly
which chunk was in flight.

## Chunk lifecycle

- `pending` -> `inflight` (journaled before the kin call).
- Success with a `# Kindex: staged N capture candidate(s) for review.` line ->
  `staged`. Never retried; treated as probably-applied. The message body is
  garbage-collected from the journal once all of the message's chunks are
  terminal.
- Success with no staged line -> `unparseable`. Never retried: retrying it burns
  17-20 seconds of a single-resident model to re-derive output the plugin cannot
  parse. Its body is garbage-collected under the same rule as `staged`: once all
  of the message's chunks are terminal, the body is collected. The payload
  survives only in the in-memory journal of the run that produced it.
- Failure -> back to `pending` with `lastError` and exponential backoff
  (2^attempts seconds, capped at 1 hour); the flush pass stops at that chunk
  until `nextAttemptAt`.
- On any later load, leftover `inflight` chunks become `staged`: ambiguous
  sends are never retried.

kin 0.54.3's `compact-hook` stages capture candidates for human review and
prints the staged-count line only when N>0, so a clean run that staged nothing
leaves no line to parse and lands in `unparseable`, not a zero-staged success.

Journals written before this rename recorded both success shapes under the old
names: `unknown` meant what `staged` means now, and `empty` meant what
`unparseable` means now. They are not rewritten on load; `unknown` is treated
exactly like `staged` everywhere states are consulted. Legacy `empty` chunks
keep their old behavior instead: they are terminal but retain their payload
bodies, because the retention cap still keys on that name.

Only messages after the latest completed compaction boundary re-enter capture
consideration; older entries shrink to their dedup key. The file itself is
removed only on `session.deleted`, after a successful drain.

## Options (defaults)

`kinBin` "kin" · `configPath` null · `env` {} · `chunkChars` 3400 ·
`chunkTimeoutMs` 120000 · `compactChunkTimeoutMs` 90000 · `sweepStaleMs`
43200000 (12h) · `toolOutputChars` 1500 · `dropRecentTurns` 2 ·
`captureOnIdle` true · `minCaptureChars` 6000 · `maxChunks` 8 (also the per-pass
cap for the idle journal drain) ·
`idleCooldownMs` 0 ·
`captureOnCompact` true · `maxFlushChunks` 3 · `contextLevel` "summarized" ·
`contextTokens` 800 · `contextTimeoutMs` 8000 · `trustedOnly` false ·
`prime` true · `primeTokens` 500 · `primeTimeoutMs` 5000 · `debug` false ·
`terminalJournalRetentionMs` 1209600000 (14d, 0 disables) · `archiveRetentionMs`
7776000000 (90d, 0 disables)

## Extraction output budget (required kindex config)

The config file passed via `configPath` must set `llm.extract_max_tokens` to at
least 2000:

```yaml
llm:
  extract_max_tokens: 2000
```

kin's extraction call hardcodes a 1000-token output limit, while a complete
five-array extraction needs roughly 1700-1900 tokens. The reply is cut mid-JSON,
the parse throws, kin swallows it and exits 0 having staged nothing — the run
looks like a success. The key exists through the
`patches/kindex-extract-prompt-budget.patch` entry in the repo flake, which adds
it with a default of 1000; the setting has no effect unless that patch is applied
AND the key is set. The patch is a temporary workaround for upstream
wandercom/kindex and is to be dropped once an upstream release raises the
default. A correct extraction generates about 1900 output tokens, roughly 28
seconds of model time and 34 seconds of wall time, which is why
`compactChunkTimeoutMs` is 90000.

## Prerequisites

- `kin` on PATH (or `kinBin` set). Subprocesses spawn via `Bun.spawn`, so the
  Bun plugin runtime is required.
- A kin config file where `configPath` points (here
  `~/.config/kindex/opencode.yaml`).
- Whatever environment kin's capture path needs. This config supplies
  `ANTHROPIC_BASE_URL` (local oMLX server) and `OMLX_KEY` (read from
  `secrets/omlx-key`) through the plugin `env` option.

## Known caveats

- **Zero-capture runs are silent upstream.** Capture itself works — it has since
  kindex v0.53.0, and a successful run prints `# Kindex: staged N`. What is
  broken is that a run staging nothing still exits 0: `llm_extract` never checks
  `stop_reason`, so a truncated JSON body parses to nothing and the failure is
  indistinguishable from success
  ([opencode-config issue #3](https://github.com/Gipetto/opencode-config/issues/3)).
  The local prompt-budget patch (`d6542a4b0f`, 2026-11-06) plus
  `extract_max_tokens: 6000` in the kin config (2026-12-14) cut the measured rate
  from ~28% to ~6.5% — 861 unparseable against 2237 staged before, 44 against 629
  after — but reduced it rather than removing it. The plugin separates the two: a
  run with no staged line marks the chunk `unparseable` rather than `staged`, and
  `unparseable` chunks keep their conversation text so it can be inspected. They
  are not retried.
- **Success is unverified.** A chunk "succeeds" on kin exit code 0 alone; the
  `staged` state means applied-but-unconfirmed and is never retried. The caveat
  above makes this worse. A successful run whose stdout has no staged-count line
  is recorded as `unparseable` instead, so the two are distinguishable in the
  journal.
- **No idle event, nothing to recover.** `dropRecentTurns` (default 2) no
  longer costs the last turns: every idle event journals the whole recent
  boundary immediately, through `persistIdleSession` with `includeRecent: true`,
  and the later cooldown flush sends everything still pending, so those turns
  are captured. What remains is a session that never emits an idle event at all
  — killed partway through its first turn. It has no journal file, so neither
  the startup sweep nor the deleted-event drain can recover anything for it.
- **Startup sweep bound.** A process starting after crashes replays at most 50
  stale journals per start, oldest first.
- **The size gate only sees post-compaction turns.** `minCaptureChars` measures
  the conversation after the latest compaction boundary, so a chunk journaled
  but never sent before a compaction stops counting toward the gate. Such a
  backlog can wait a long time, since each new idle window is measured only
  against the turns since the last compaction. Nothing is lost: the flush sends
  every due pending chunk, so the backlog drains on the next window that
  crosses the gate, on a session deletion, or on a restart. Accepted
  deliberately — counting unattempted chunks toward the gate would let freshly
  persisted content trigger capture instead of waiting for the size gate.
- **`toolOutputChars` is effectively write-once.** A journal item's dedup key is
  message id plus a hash of the serialized text, so lowering the cap re-keys every
  message whose tool output was longer than the new value. The plugin cannot tell
  "same message, rendered differently" from "new message", so it re-captures them.
  Deploying the 400-char cap re-captured 55 messages: both copies went to kin, 21
  minutes of avoidable model time, and 249 duplicate candidates in the review queue
  (measured 2026-12-17 across 75 journals). The re-captured population grows with
  journal history, so the same edit costs more the later it is made. kin does not
  deduplicate staged candidates — three identical passes into one store staged 15
  candidates carrying 15 distinct `payload_digest` values, because the model rewrites
  each candidate slightly differently on every call — so the duplicates arrive as
  near-duplicates needing human triage, not identical rows that could be collapsed.
