import { createHash, randomUUID } from "node:crypto"
import { chmod, mkdir, open, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve as resolvePath } from "node:path"

import { Plugin } from "@opencode/plugin"

const DEFAULTS = {
  kinBin: "kin", configPath: null, env: {}, chunkChars: 3400,
  chunkTimeoutMs: 120000, compactChunkTimeoutMs: 10000, sweepStaleMs: 43200000,
  interactiveLockWaitMs: 20000, stateRoot: null,
  toolOutputChars: 1500, dropRecentTurns: 2,
  captureOnIdle: true, minCaptureChars: 6000, maxChunks: 8, idleCooldownMs: 0,
  runningTurnMaxMs: 3600000,
  captureOnCompact: true, maxFlushChunks: 3, contextLevel: "summarized",
  abandonAfterMs: 604800000, abandonAfterChunks: 256,
  contextTokens: 800, contextTimeoutMs: 8000, trustedOnly: false,
  prime: true, primeTokens: 500, primeTimeoutMs: 5000, debug: false,
  terminalJournalRetentionMs: 1209600000, archiveRetentionMs: 7776000000,
}

const projectRoot = new URL("../../", import.meta.url)
const resolveConfigPath = (path) => !path || path.startsWith("/") ? path : new URL(path, projectRoot).pathname
const hash = (value) => createHash("sha256").update(value).digest("hex")
const stamp = () => `[kindex] ${new Date().toISOString()}`
const truncate = (text, max) => text.length <= max ? text : `${text.slice(0, max)}\n[truncated]`

export const matchesLocation = (location, expected) => Boolean(
  location?.directory && expected?.directory &&
  resolvePath(location.directory) === resolvePath(expected.directory) &&
  (location.workspaceID ?? null) === (expected.workspaceID ?? null),
)

export const serializeMessage = (message, options) => {
  // The cap must come from the caller's options: flushJournal stores messageKey(message,
  // text) and markCaptured recomputes it, so two sites reading different values would give
  // the same message two keys and it would never be marked captured.
  const toolCap = options?.toolOutputChars ?? Infinity
  if (message.type === "user") return message.text ? `[User]: ${message.text}` : ""
  if (message.type === "compaction") {
    return message.status === "completed" && message.summary ? `[Previous summary]: ${message.summary}` : ""
  }
  if (message.type !== "assistant") return ""
  const out = []
  for (const part of message.content || []) {
    if (part.type === "text" && part.text) out.push(`[Assistant]: ${part.text}`)
    if (part.type !== "tool") continue
    const state = part.state || {}
    out.push(`[Tool call]: ${part.name}(${JSON.stringify(state.input ?? {})})`)
    if (state.status === "completed") {
      const body = (state.content || []).map((item) => item.type === "text" ? item.text : item.uri || "[file]").join("\n")
      out.push(`[Tool result]: ${truncate(body, toolCap)}`)
    } else if (state.status === "error") {
      out.push(`[Tool error]: ${state.error?.message || state.error || "unknown error"}`)
    }
  }
  return out.join("\n")
}

export const chunkText = (text, size, maxChunks = Infinity) => {
  const limit = Math.max(500, size)
  const chunks = []
  let rest = text
  while (rest.length > limit && chunks.length < maxChunks) {
    let end = rest.lastIndexOf("\n\n", limit)
    if (end < limit * 0.5) end = limit
    chunks.push(rest.slice(0, end))
    rest = rest.slice(end)
  }
  if (rest && chunks.length < maxChunks) chunks.push(rest)
  return chunks
}

const emptyJournal = () => ({ version: 1, messages: [] })

// Journals written by this process never need the startup sweep; only files
// left behind by earlier processes do, and they are all written through here.
const liveSessions = new Set()
// A removed journal must stay removed: write() rewrites the whole file with no
// existence check, so a flush holding a stale copy would resurrect it.
const removedSessions = new Set()

// The sweep replays week-old backlog through the LLM, so each location is swept once per
// process: setup() runs on every session init, and re-replaying every init starves the LLM.
const sweptLocations = new Set()

// One kin child at a time across every session and location in this process: concurrent
// extraction streams thrash the memory guard and the offloaded expert weights.
let kinChain = Promise.resolve()
const LOCK_UNACQUIRED = Symbol("kin-lock-unacquired")
export const kinLockDirFor = (stateRoot) =>
  join(stateRoot || process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
    "opencode", "kindex-compaction", ".kin-lock")

// Single non-blocking attempt: for work that is better skipped than delayed, so an
// interactive turn never queues behind a capture.
export const tryKinFileLock = async (lockDir, task) => {
  await mkdir(dirname(lockDir), { recursive: true })
  try {
    await mkdir(lockDir)
  } catch (error) {
    if (error?.code === "EEXIST") return null
    throw error
  }
  try {
    await writeFile(join(lockDir, "owner"), JSON.stringify({ pid: process.pid, at: Date.now() }))
  } catch {}
  try {
    return await task()
  } finally {
    await rm(lockDir, { recursive: true, force: true })
  }
}
const withBoundedKinLock = async (lockDir, task, waitMs) => {
  const held = await withKinFileLock(lockDir, task, { waitMs })
  return held === LOCK_UNACQUIRED ? task() : held
}
export const resetKinLockForTests = () => { kinChain = Promise.resolve() }
const withGlobalKinLock = (task) => {
  const next = kinChain.catch(() => {}).then(task)
  kinChain = next.catch(() => {})
  return next
}

// OpenCode instantiates this plugin once per location, so a module-level chain only
// serialises one location. The lock directory is shared by every location and process
// under the state root, which is the only scope wide enough for one kin child.
const KIN_LOCK_STALE_MS = 300000
const KIN_LOCK_WAIT_MS = 900000
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const withKinFileLock = async (lockDir, task, { staleMs = KIN_LOCK_STALE_MS, waitMs = KIN_LOCK_WAIT_MS } = {}) => {
  const owner = join(lockDir, "owner")
  const started = Date.now()
  // mkdir must stay non-recursive: with recursive:true it resolves instead of throwing
  // EEXIST, which would let every caller "acquire" the same lock.
  await mkdir(dirname(lockDir), { recursive: true })
  while (true) {
    try {
      await mkdir(lockDir)
      break
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
      if (Date.now() - started > waitMs) return LOCK_UNACQUIRED
      try {
        const held = await stat(lockDir)
        if (Date.now() - held.mtimeMs > staleMs) await rm(lockDir, { recursive: true, force: true })
      } catch {}
      await sleep(250)
    }
  }
  const touch = async () => {
    const now = new Date()
    try {
      await writeFile(owner, JSON.stringify({ pid: process.pid, at: Date.now() }))
      await utimes(lockDir, now, now)
    } catch {}
  }
  await touch()
  // A capture can outlive the stale window, so the holder must keep the lock warm.
  const beat = setInterval(() => { void touch() }, Math.max(1000, Math.floor(staleMs / 3)))
  try {
    return await task()
  } finally {
    clearInterval(beat)
    await rm(lockDir, { recursive: true, force: true })
  }
}

// A pending chunk in backoff still needs a later pass, so "due" is not required.
// Only a non-empty journal whose every chunk is terminal may be skipped: a
// zero-chunk journal is the quiet-exit case the sweep exists to recover.
const allChunksTerminal = (journal) => journal.messages.length > 0 && journal.messages.every((item) =>
  item.chunks.every((chunk) => chunk.state !== "pending" && chunk.state !== "inflight"))

// A journal store's archive lives beside its dir under the same state root, so
// renaming a journal into it never crosses a filesystem boundary.
const ARCHIVE_DIR_NAME = "kindex-compaction-archive"
const archiveDirFor = (store) =>
  join(dirname(store.dir), ARCHIVE_DIR_NAME, basename(store.dir))
// The archive root is <state root>/opencode/kindex-compaction-archive; the
// per-project archive above is a subdir of it named after the live journal dir.
const archiveRootFor = (options) => join(
  options?.stateRoot || process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
  "opencode", ARCHIVE_DIR_NAME,
)

export const archiveTerminalJournals = async ({ store, options, now = Date.now() }) => {
  const retention = options?.terminalJournalRetentionMs ?? DEFAULTS.terminalJournalRetentionMs
  if (!(retention > 0)) return 0
  const cutoff = now - retention
  const archiveDir = archiveDirFor(store)
  let archived = 0
  for (const { sessionID, mtimeMs } of await store.list()) {
    if (mtimeMs >= cutoff) continue
    let journal
    try {
      journal = await store.read(sessionID)
    } catch (error) {
      // Unreadable or corrupt: leave it in place for a later pass or a human.
      console.warn(`${stamp()} journal ${sessionID} archive skipped: ${error.message}`)
      continue
    }
    if (!allChunksTerminal(journal)) continue
    try {
      await mkdir(archiveDir, { recursive: true, mode: 0o700 })
      const from = store.fileFor(sessionID)
      await rename(from, join(archiveDir, basename(from)))
      archived++
    } catch (error) {
      console.warn(`${stamp()} journal ${sessionID} archive failed: ${error.message}`)
    }
  }
  if (archived) console.warn(`${stamp()} archived ${archived} terminal journal(s) to ${archiveDir}`)
  return archived
}

export const pruneArchive = async ({ options, now = Date.now() }) => {
  const retention = options?.archiveRetentionMs ?? DEFAULTS.archiveRetentionMs
  if (!(retention > 0)) return 0
  // Default to this process's state root; tests and alternate roots pass
  // archiveRoot explicitly.
  const root = options?.archiveRoot || archiveRootFor(options)
  const cutoff = now - retention
  let entries
  try {
    entries = await readdir(root, { recursive: true, withFileTypes: true })
  } catch (error) {
    if (error.code !== "ENOENT") console.warn(`${stamp()} archive prune skipped: ${error.message}`)
    return 0
  }
  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue
    const file = join(entry.parentPath ?? root, entry.name)
    try {
      if ((await stat(file)).mtimeMs >= cutoff) continue
      await rm(file, { force: true })
      removed++
    } catch (error) {
      console.warn(`${stamp()} archive prune failed for ${file}: ${error.message}`)
    }
  }
  if (removed) console.warn(`${stamp()} pruned ${removed} archive file(s) from ${root}`)
  return removed
}

export const sweepOnce = async ({ ctx, store }) => {
  const locationKey = ctx.location?.directory ?? ""
  if (sweptLocations.has(locationKey)) return { swept: false }
  sweptLocations.add(locationKey)
  const opt = { ...DEFAULTS, ...ctx.options }
  const staleBefore = Date.now() - opt.sweepStaleMs
  const journals = (await store.list()).sort((a, b) => a.mtimeMs - b.mtimeMs).slice(0, 50)
  for (const { sessionID, mtimeMs } of journals) {
    if (ctx.signal?.aborted) break
    try {
      const journal = await store.read(sessionID)
      if (allChunksTerminal(journal)) continue
      await ctx.capture(sessionID, mtimeMs < staleBefore, undefined, "startup sweep")
    }
    catch (error) { console.error(stamp(), "sweep skipped", sessionID, error.message) }
  }
  if (opt.terminalJournalRetentionMs > 0) {
    try { await archiveTerminalJournals({ store, options: opt }) }
    catch (error) { console.error(stamp(), "journal archive failed", error.message) }
  }
  if (opt.archiveRetentionMs > 0) {
    try { await pruneArchive({ options: opt }) }
    catch (error) { console.error(stamp(), "archive prune failed", error.message) }
  }
  return { swept: true }
}

const STAGED_LINE = /# Kindex: staged (\d+)/
const MAX_EMPTY_PAYLOADS = 200
const parseStaged = (stdout) => {
  const match = STAGED_LINE.exec(stdout || "")
  return match ? Number(match[1]) : null
}
const stateAfter = (result) => result.status === "failure"
  ? "pending"
  : result.staged === null ? "unparseable" : "staged"

export const createJournalStore = (root, projectKey) => {
  const dir = join(root, "opencode", "kindex-compaction", hash(projectKey))
  const fileFor = (sessionID) => join(dir, `${hash(sessionID)}.json`)
  return {
    dir,
    fileFor,
    async read(sessionID) {
      if (removedSessions.has(`${hash(projectKey)}:${sessionID}`)) return emptyJournal()
      try {
        const journal = JSON.parse(await readFile(fileFor(sessionID), "utf8"))
        if (journal.version !== 1 || !Array.isArray(journal.messages)) throw new Error("invalid journal")
        return journal
      } catch (error) {
        if (error.code === "ENOENT") return emptyJournal()
        throw error
      }
    },
    async write(sessionID, journal) {
      const token = `${hash(projectKey)}:${sessionID}`
      if (removedSessions.has(token)) return
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await chmod(dir, 0o700)
      const file = fileFor(sessionID)
      const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
      const handle = await open(temp, "wx", 0o600)
      try {
        if (!journal.createdAt) journal.createdAt = Date.now()
        await handle.writeFile(JSON.stringify({ ...journal, session: sessionID }))
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(temp, file)
      await chmod(file, 0o600)
      const parent = await open(dirname(file), "r")
      try { await parent.sync() } finally { await parent.close() }
      liveSessions.add(token)
    },
    async list({ includeLive = false } = {}) {
      let names
      try { names = await readdir(dir) } catch (error) {
        if (error.code === "ENOENT") return []
        throw error
      }
      const found = []
      for (const name of names.filter((entry) => entry.endsWith(".json"))) {
        try {
          const journal = JSON.parse(await readFile(join(dir, name), "utf8"))
          if (journal.version !== 1 || !Array.isArray(journal.messages)) continue
          const sessionID = journal.session
          if (typeof sessionID !== "string") continue
          // liveSessions hides this process's own journals from the startup sweep,
          // but the idle drain must see them: the owning session may never fire its
          // own idle event, so this process's queue is the only way to that journal.
          if (!includeLive && liveSessions.has(`${hash(projectKey)}:${sessionID}`)) continue
          found.push({ sessionID, mtimeMs: (await stat(join(dir, name))).mtimeMs })
        } catch {}
      }
      return found
    },
    async remove(sessionID) {
      await rm(fileFor(sessionID), { force: true })
      removedSessions.add(`${hash(projectKey)}:${sessionID}`)
    },
  }
}

const latestBoundary = (messages) => {
  let index = -1
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].type === "compaction" && messages[i].status === "completed") index = i
  }
  return messages.slice(index + 1)
}

const conversationTopic = (messages, fallback) => {
  const firstUser = latestBoundary(messages).find((message) => message.type === "user" && message.text)
  const topic = firstUser?.text?.replace(/\s+/g, " ").trim().slice(0, 90)
  return topic || fallback
}

const idleMessages = (messages, turnsToKeep) => {
  let userTurns = 0
  let end = messages.length
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].type !== "user") continue
    userTurns++
    if (userTurns > turnsToKeep) break
    end = i
  }
  return messages.slice(0, end)
}

export const messageKey = (message, text) => `${message.id}:${hash(text)}`

export const needsFlush = (messages, journal, options) => {
  const existing = new Set(journal.messages
    .filter((item) => item.captured || item.chunks.some((chunk) => chunk.state !== "pending"))
    .map((item) => item.key))
  let added = 0
  for (const message of latestBoundary(messages)) {
    const text = serializeMessage(message, options)
    if (!text || existing.has(messageKey(message, text))) continue
    added += text.length
  }
  if (added > 0 && added >= options.minCaptureChars) return true
  const now = Date.now()
  // A chunk that has never been attempted is not "due": freshly persisted content
  // waits for the size gate above. Chunks in backoff have attempts >= 1 and still
  // retry when nextAttemptAt passes.
  return journal.messages.some((item) => item.chunks.some((chunk) =>
    chunk.state === "pending" && chunk.attempts > 0 && (chunk.nextAttemptAt ?? 0) <= now))
}

const recordAttempt = (chunk, result, now) => {
  chunk.kinExit = result.exit ?? null
  chunk.kinDurationMs = result.durationMs ?? null
  chunk.kinStaged = result.staged ?? null
  chunk.lastAttemptAt = now
}

const trimEmptyPayloads = (journal) => {
  const held = []
  for (const item of journal.messages) {
    if (item.chunks.some((chunk) => chunk.state === "empty")) held.push(item)
  }
  for (const item of held.slice(0, Math.max(0, held.length - MAX_EMPTY_PAYLOADS))) {
    delete item.source
    for (const chunk of item.chunks) delete chunk.body
  }
}

// "unknown" is the pre-rename name for "staged"; legacy journals keep it on disk.
// "unparseable" is deliberately absent: it means the run exited 0 having staged nothing,
// which is an upstream extraction truncation (max_tokens=1000, stop_reason unchecked), not
// a verdict on the content. Pruning the body there destroys the only copy of material a
// fixed extractor could still capture. This retains the payload only; it does not make the
// chunk retryable, since the chunk loop only picks up pending chunks.
const TERMINAL_BODY_STATES = new Set(["staged", "unknown", "abandoned"])

const collectTerminalBodies = (journal, sessionID, boundaryIds) => {
  let collected = 0
  for (const item of journal.messages) {
    if (boundaryIds.has(item.id)) continue
    const terminal = item.chunks.filter((chunk) => TERMINAL_BODY_STATES.has(chunk.state) && chunk.body !== undefined)
    if (!terminal.length) continue
    collected += terminal.length
    for (const chunk of terminal) delete chunk.body
    if (item.chunks.every((chunk) => TERMINAL_BODY_STATES.has(chunk.state))) delete item.source
  }
  if (collected) console.warn(`${stamp()} journal ${sessionID} garbage-collected ${collected} chunk body(s)`)
  return collected
}

// Abandonment is per chunk, never per journal: a stale backlog must not silence capture of
// new content. Only pending chunks are eligible — inflight, staged, unparseable and
// abandoned ones are left exactly as they are.
const abandonChunks = (journal, sessionID, options, now) => {
  const pending = []
  for (const item of journal.messages) {
    for (const chunk of item.chunks) {
      if (chunk.state === "pending") pending.push(chunk)
    }
  }
  if (!pending.length) return 0
  // Legacy journals predate chunk.firstSeenAt; fall back to the journal creation stamp.
  // lastAttemptAt and file mtime are refreshed by every retry, so they can't be used here.
  const hasSeen = pending.some((chunk) => chunk.firstSeenAt)
  const ageLimit = options.abandonAfterMs ?? DEFAULTS.abandonAfterMs
  const cutoff = now - ageLimit
  let abandoned = 0
  const eligible = []
  for (const chunk of pending) {
    const born = hasSeen ? chunk.firstSeenAt : journal.createdAt
    if (born && born < cutoff) {
      chunk.state = "abandoned"
      abandoned++
    } else {
      eligible.push(chunk)
    }
  }
  const countLimit = options.abandonAfterChunks ?? DEFAULTS.abandonAfterChunks
  const excess = eligible.length - countLimit
  if (excess > 0) {
    // Keep the newest countLimit pending chunks eligible, drop the oldest excess.
    // Array#sort is stable, so same-age chunks keep journal order.
    const byAge = hasSeen
      ? eligible.slice().sort((a, b) => (a.firstSeenAt ?? 0) - (b.firstSeenAt ?? 0))
      : eligible.slice()
    for (const chunk of byAge.slice(0, excess)) {
      chunk.state = "abandoned"
      abandoned++
    }
  }
  if (abandoned) console.warn(`${stamp()} journal ${sessionID} abandoned ${abandoned} pending chunk(s)`)
  return abandoned
}

const resetAgedInflight = (journal, options, now) => {
  const timeout = options.compactChunkTimeoutMs ?? options.chunkTimeoutMs ?? DEFAULTS.compactChunkTimeoutMs
  let reset = 0
  for (const item of journal.messages) {
    for (const chunk of item.chunks) {
      if (chunk.state !== "inflight") continue
      if (now - (chunk.lastAttemptAt ?? 0) <= timeout) continue
      chunk.state = "staged"
      reset++
    }
  }
  return reset
}

export const purgeJournal = async ({ store, sessionID, options, now = Date.now(), enqueue }) => {
  const task = async () => {
    const journal = await store.read(sessionID)
    const reset = resetAgedInflight(journal, options, now)
    const dropped = journal.messages.reduce((total, item) => total + item.chunks.length, 0)
    await store.remove(sessionID)
    console.warn(`${stamp()} journal ${sessionID} dropped with ${dropped} chunk(s)`)
    return { reset, dropped }
  }
  return enqueue ? enqueue(sessionID, task) : task()
}

export const flushJournal = async ({ store, sessionID, messages, options, runKin, includeRecent = false, now = Date.now(), lockWaitMs, persistOnly = false, sideEffectFree = false, quietCheck = null, passName = "machine" }) => {
  // The compaction path is exempt from the quiet gate, whatever a caller passes:
  // it exists to save content before it leaves the context window, so yielding
  // there would lose captures rather than protect the machine.
  const gate = includeRecent ? null : quietCheck
  const journal = await store.read(sessionID)
  const sideEffectFreePersist = persistOnly && sideEffectFree
  const reset = sideEffectFreePersist ? 0 : resetAgedInflight(journal, options, now)
  const abandoned = sideEffectFreePersist ? 0 : abandonChunks(journal, sessionID, options, now)
  if (abandoned) await store.write(sessionID, journal)
  const existing = new Set(journal.messages.map((item) => item.key))
  const messagesBefore = journal.messages.length
  const source = latestBoundary(messages)
  const boundaryIds = new Set(source.map((message) => message.id))
  const collected = sideEffectFreePersist ? 0 : collectTerminalBodies(journal, sessionID, boundaryIds)
  const candidates = includeRecent ? source : idleMessages(source, options.dropRecentTurns)
  for (const message of candidates) {
    const text = serializeMessage(message, options)
    if (!text) continue
    const key = messageKey(message, text)
    if (existing.has(key)) continue
    const topic = source.find((item) => item.type === "user" && item.text)?.text
      ?.replace(/\s+/g, " ").trim().slice(0, 90) || "session"
    journal.messages.push({
      key, id: message.id, source: text, topic, captured: false,
      chunks: chunkText(text, options.chunkChars - topic.length - 4)
        .map((body) => ({ body, state: "pending", attempts: 0, nextAttemptAt: 0, firstSeenAt: now })),
    })
  }

  if (persistOnly) {
    // Only a journal nothing touched may skip the write: resetAgedInflight and
    // collectTerminalBodies mutate in place, and the latter logs about work a
    // skipped write would throw away. With no new messages and no such changes,
    // writing would create a stub journal that the startup sweep re-lists
    // forever without ever having work to do.
    if (journal.messages.length === messagesBefore && reset === 0 && collected === 0) return { attempted: 0, failed: false, journal }
    await store.write(sessionID, journal)
    // Debounce persistence stops here: the chunks just written are all "pending",
    // which needsFlush does not count as already-handled, so the later cooldown
    // flush still sees them and captures each turn exactly once.
    return { attempted: 0, failed: false, journal }
  }
  await store.write(sessionID, journal)
  const limit = includeRecent ? options.maxFlushChunks : options.maxChunks
  const chunkTimeoutMs = includeRecent
    ? options.compactChunkTimeoutMs ?? options.chunkTimeoutMs
    : options.chunkTimeoutMs
  let attempted = 0
  for (const item of journal.messages) {
    for (const chunk of item.chunks) {
      if (attempted >= limit) return { attempted, failed: false, journal }
      if (chunk.state !== "pending") continue
      if (chunk.nextAttemptAt > now) continue
      // Checked before any mutation, so a deferral needs no extra write: the
      // chunk is still exactly as the last pass left it.
      if (gate && !await gate()) {
        console.warn(`${stamp()} capture deferred for session ${sessionID}; ${passName} busy after ${attempted} chunk(s)`)
        return { attempted, failed: false, deferred: true, journal }
      }
      chunk.state = "inflight"
      chunk.attempts++
      await store.write(sessionID, journal)
      attempted++
      const result = await runKin(`${item.topic}\n\n${chunk.body}`, chunkTimeoutMs, lockWaitMs)
      if (result.status === "skipped") {
        // Lock contention is not the chunk's failure: revert the attempt and the
        // inflight mark, no backoff, so a later flush retries it untouched.
        // nextAttemptAt is left as-is on purpose — a skip earns no penalty.
        chunk.state = "pending"
        chunk.attempts--
        await store.write(sessionID, journal)
        console.warn(`${stamp()} capture skipped for session ${sessionID}; kin lock busy`)
        return { attempted, failed: false, skipped: true, journal }
      }
      recordAttempt(chunk, result, now)
      if (result.status === "failure") {
        chunk.state = "pending"
        chunk.lastError = result.error || result.status
        chunk.nextAttemptAt = now + Math.min(3600000, 1000 * 2 ** Math.min(chunk.attempts, 12))
        await store.write(sessionID, journal)
        return { attempted, failed: true, journal }
      }
      chunk.state = stateAfter(result)
      if (chunk.state !== "pending") item.captured = true
      await store.write(sessionID, journal)
    }
  }
  trimEmptyPayloads(journal)
  await store.write(sessionID, journal)
  return { attempted, failed: false, journal }
}

export const flushStoredJournal = async ({ store, sessionID, options, runKin, now = Date.now(), maxChunks = Infinity, quietCheck = null, respectBackoff = true, passName = "machine" }) => {
  const journal = await store.read(sessionID)
  if (!journal) return { attempted: 0, failed: false }
  resetAgedInflight(journal, options, now)
  const abandoned = abandonChunks(journal, sessionID, options, now)
  if (abandoned) await store.write(sessionID, journal)
  let attempted = 0
  for (const item of journal.messages) {
    for (const chunk of item.chunks) {
      if (attempted >= maxChunks) return { attempted, failed: false, incomplete: true }
      if (chunk.state !== "pending") continue
      if (respectBackoff && chunk.nextAttemptAt > now) continue
      // Checked before any mutation, so a deferral needs no extra write: the
      // chunk is still exactly as the last pass left it.
      if (quietCheck && !await quietCheck()) {
        console.warn(`${stamp()} capture deferred for session ${sessionID}; ${passName} busy after ${attempted} chunk(s)`)
        return { attempted, failed: false, deferred: true }
      }
      chunk.state = "inflight"
      chunk.attempts++
      await store.write(sessionID, journal)
      attempted++
      const result = await runKin(`${item.topic}\n\n${chunk.body}`,
        options.compactChunkTimeoutMs ?? options.chunkTimeoutMs)
      if (result.status === "skipped") {
        // Lock contention is not the chunk's failure: revert the attempt and the
        // inflight mark, no backoff, so a later flush retries it untouched.
        // nextAttemptAt is left as-is on purpose — a skip earns no penalty.
        chunk.state = "pending"
        chunk.attempts--
        await store.write(sessionID, journal)
        console.warn(`${stamp()} capture skipped for session ${sessionID}; kin lock busy`)
        return { attempted, failed: false, skipped: true }
      }
      recordAttempt(chunk, result, now)
      if (result.status === "failure") {
        chunk.state = "pending"
        chunk.lastError = result.error || result.status
        chunk.nextAttemptAt = now + Math.min(3600000, 1000 * 2 ** Math.min(chunk.attempts, 12))
        await store.write(sessionID, journal)
        return { attempted, failed: true }
      }
      chunk.state = stateAfter(result)
      await store.write(sessionID, journal)
    }
  }
  trimEmptyPayloads(journal)
  await store.write(sessionID, journal)
  return { attempted, failed: false }
}

// Idle events only reach the sessions that fire them, so a journal whose session
// never idles would sit forever. The idle flush calls this after its own pending
// set: journals need no live session, so every stored one is reachable.
export const drainStoredJournals = async ({ store, options, runKin, enqueue, quietCheck = null, skip = null, limit = options.maxChunks, now = Date.now(), shouldStop = () => false }) => {
  const journals = (await store.list({ includeLive: true })).sort((a, b) => a.mtimeMs - b.mtimeMs)
  let attempted = 0
  let drained = 0
  let incomplete = false
  for (const { sessionID } of journals) {
    if (shouldStop()) break
    if (attempted >= limit) {
      incomplete = true
      break
    }
    if (skip && skip.has(sessionID)) continue
    const journal = await store.read(sessionID)
    if (!journal) continue
    if (!journal.messages.some((item) => item.chunks.some((chunk) =>
      chunk.state === "pending" && (chunk.nextAttemptAt ?? 0) <= now))) continue
    const result = await enqueue(sessionID, () => flushStoredJournal({
      store, sessionID, options, runKin, now,
      maxChunks: limit - attempted, quietCheck, passName: "journal drain",
    }))
    attempted += result.attempted
    if (result.attempted > 0) drained++
    if (result.deferred || result.failed || result.skipped || result.incomplete) {
      incomplete = true
      break
    }
  }
  if (attempted > 0) {
    console.warn(`${stamp()} journal drain attempted ${attempted} chunk(s) across ${drained} journal(s)`)
  }
  return { attempted, incomplete }
}

const run = async (bin, args, input, timeoutMs, cwd, env) => {
  const startedAt = Date.now()
  let proc
  try {
    proc = Bun.spawn([bin, ...args], {
      cwd, env: { ...process.env, ...(env || {}) },
      stdin: input == null ? "ignore" : new TextEncoder().encode(input),
      stdout: "pipe", stderr: "pipe",
    })
  } catch (error) {
    return { status: "failure", error: error.message, exit: null, durationMs: Date.now() - startedAt, staged: null }
  }
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try { proc.kill(9) } catch {}
  }, timeoutMs)
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ])
    const succeeded = !timedOut && code === 0
    return {
      status: succeeded ? "success" : "failure",
      stdout: stdout.trim(),
      error: timedOut ? "timed out" : code !== 0 ? stderr.trim() || `exit ${code}` : "",
      exit: code,
      durationMs: Date.now() - startedAt,
      staged: succeeded ? parseStaged(stdout) : null,
    }
  } catch (error) {
    return { status: "failure", error: error.message, exit: null, durationMs: Date.now() - startedAt, staged: null }
  } finally {
    clearTimeout(timer)
  }
}

export default Plugin.define({
  id: "kindex-compaction",
  async setup(ctx) {
    const opt = { ...DEFAULTS, ...ctx.options }
    opt.configPath = resolveConfigPath(opt.configPath)
    const directory = ctx.location.project?.directory || ctx.location.directory
    const stateRoot = opt.stateRoot || process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
    const store = createJournalStore(stateRoot, directory)
    const primed = new Map()
    const queues = new Map()
    const fallbackTopic = directory.split("/").filter(Boolean).pop() || "session"
    const note = (...args) => { if (opt.debug) console.error(stamp(), ...args) }
    const kinArgs = (args) => opt.configPath ? [...args, "--config", opt.configPath] : args
    const runKin = (input, timeoutMs = opt.chunkTimeoutMs) => run(opt.kinBin, kinArgs(["compact-hook"]), input, timeoutMs, directory, opt.env)
    const kinLockDir = join(stateRoot, "opencode", "kindex-compaction", ".kin-lock")
    // Shared across every location and process under this state root: the last
    // time ANY location saw an idle event, which is what defines "machine quiet".
    const idleHeartbeatFile = join(stateRoot, "opencode", "kindex-compaction", ".last-idle")
    let idleTimer = null
    let runningTurnTimer = null
    let disposed = false
    const pendingIdle = new Set()
    // Sessions seen started but not finished, with the time each started. While
    // non-empty the heartbeat is refreshed so capture stays deferred for the whole
    // turn; the timestamp bounds how long a missed end event can hold the machine.
    const runningTurns = new Map()
    const touchIdleHeartbeat = async () => {
      try {
        await mkdir(dirname(idleHeartbeatFile), { recursive: true })
        const temp = `${idleHeartbeatFile}.${process.pid}.${randomUUID()}.tmp`
        await writeFile(temp, String(Date.now()))
        await rename(temp, idleHeartbeatFile)
      } catch (error) { note("heartbeat write failed", error.message) }
    }
    const readIdleHeartbeat = async () => {
      try {
        const n = Number(await readFile(idleHeartbeatFile, "utf8"))
        return Number.isFinite(n) ? n : 0
      } catch { return 0 }
    }
    const machineQuiet = async () => {
      if (opt.idleCooldownMs === 0) return true
      // A missing heartbeat reads as 0, which is older than any cooldown: no
      // heartbeat means nothing was seen running, so the machine is quiet.
      return Date.now() - (await readIdleHeartbeat()) >= opt.idleCooldownMs
    }
    const kinAttempt = async (input, timeoutMs, lockWaitMs) => {
      const result = await withGlobalKinLock(() =>
        withKinFileLock(kinLockDir, () => runKin(input, timeoutMs),
          lockWaitMs == null ? undefined : { waitMs: lockWaitMs }))
      // Unlike withBoundedKinLock, an unacquired lock here must SKIP rather than run
      // unlocked: capture may never overlap another kin child.
      if (result === LOCK_UNACQUIRED) {
        note("kin compact-hook", "skipped", "lock busy")
        return { status: "skipped", exit: null, durationMs: 0, staged: null }
      }
      note("kin compact-hook", "exit", result.exit, "duration", result.durationMs,
        "staged", result.staged, "state", stateAfter(result))
      return result
    }
    const serialize = (sessionID) => ctx.session.context({ sessionID })
    const enqueue = (sessionID, task) => {
      const previous = queues.get(sessionID) || Promise.resolve()
      const current = previous.catch(() => {}).then(task)
      queues.set(sessionID, current)
      return current.finally(() => { if (queues.get(sessionID) === current) queues.delete(sessionID) })
    }
    const compactionPersists = new Map()
    const trackCompactionPersist = (sessionID, promise) => {
      const tracked = promise.catch((error) => {
        console.error(stamp(), "compaction journal write failed", sessionID, error)
      })
      const pending = compactionPersists.get(sessionID) || new Set()
      compactionPersists.set(sessionID, pending)
      pending.add(tracked)
      void tracked.then(() => {
        pending.delete(tracked)
        if (!pending.size && compactionPersists.get(sessionID) === pending) {
          compactionPersists.delete(sessionID)
        }
      })
      return tracked
    }
    const scheduleCompactionPersist = (sessionID, snapshot) => {
      const pending = Promise.resolve(snapshot).then((messages) => enqueue(sessionID, () =>
        flushJournal({
          store, sessionID, messages, options: opt, runKin: kinAttempt,
          persistOnly: true, sideEffectFree: true, includeRecent: true,
        })))
      return trackCompactionPersist(sessionID, pending)
    }
    const compactionSnapshot = async (sessionID) => {
      const snapshot = serialize(sessionID)
      scheduleCompactionPersist(sessionID, snapshot)
      return { messages: await snapshot }
    }
    const capture = (sessionID, includeRecent, lockWaitMs, passName) => enqueue(sessionID, async () => {
      const messages = await serialize(sessionID)
      const result = await flushJournal({ store, sessionID, messages, options: opt, runKin: kinAttempt, includeRecent, lockWaitMs, quietCheck: machineQuiet, passName })
      if (result.failed) console.warn(`${stamp()} capture failed for session ${sessionID}; source remains in the private journal`)
      note("capture", sessionID, result.attempted, result.failed ? "failed" : "attempted")
      return { messages, failed: result.failed, skipped: result.skipped, deferred: result.deferred }
    })
    const markCaptured = (sessionID, messages) => enqueue(sessionID, async () => {
      const journal = await store.read(sessionID)
      const keys = new Set()
      for (const message of latestBoundary(messages)) {
        const text = serializeMessage(message, opt)
        if (text) keys.add(messageKey(message, text))
      }
      let marked = 0
      for (const item of journal.messages) {
        if (item.captured || !keys.has(item.key)) continue
        // Persisted but never attempted: still counts toward the size gate, so it
        // must not be marked handled by a window that closed with the gate shut.
        if (item.chunks.some((chunk) => chunk.state === "pending" && chunk.attempts === 0)) continue
        item.captured = true
        marked++
      }
      if (marked) await store.write(sessionID, journal)
      note("watermark", sessionID, marked)
    })
    const captureIdleSession = async (sessionID) => {
      const messages = await serialize(sessionID)
      const journal = await store.read(sessionID)
      if (needsFlush(messages, journal, opt)) {
        const result = await capture(sessionID, false, undefined, "idle flush")
        await markCaptured(sessionID, messages)
        // A capture that deferred, failed, or was skipped leaves its chunk
        // pending, so the pass still has work due and must re-arm the idle timer.
        return Boolean(result && (result.deferred || result.failed || result.skipped))
      }
      else note("idle gate closed", sessionID)
      await markCaptured(sessionID, messages)
      return false
    }
    const persistIdleSession = async (sessionID) => {
      try {
        const messages = await serialize(sessionID)
        await enqueue(sessionID, () => flushJournal({
          store, sessionID, messages, options: opt, runKin: kinAttempt,
          persistOnly: true, includeRecent: true,
        }))
      } catch (error) {
        console.error(stamp(), "debounce journal write failed", sessionID, error)
      }
    }
    const flushPendingIdle = async () => {
      if (disposed) return
      const sessions = [...pendingIdle]
      pendingIdle.clear()
      let captureIncomplete = false
      for (const sessionID of sessions) {
        if (disposed) return
        try {
          if (await captureIdleSession(sessionID)) captureIncomplete = true
        } catch (error) {
          console.error(stamp(), "debounced idle flush failed", sessionID, error)
        }
      }
      let drainIncomplete = false
      try {
        const drain = await drainStoredJournals({
          store, options: opt, runKin: kinAttempt, enqueue,
          quietCheck: machineQuiet, skip: new Set(sessions),
          shouldStop: () => disposed || activeSignal.aborted,
        })
        drainIncomplete = Boolean(drain && drain.incomplete)
      } catch (error) {
        console.error(stamp(), "journal drain failed", error)
      }
      if (opt.terminalJournalRetentionMs > 0) {
        try { await archiveTerminalJournals({ store, options: opt }) }
        catch (error) { console.error(stamp(), "journal archive failed", error.message) }
      }
      // The idle timer is armed only by idle events, so a pass that leaves work
      // behind must re-arm it: a machine that goes quiet afterwards would never
      // get another event to continue the backlog.
      if ((captureIncomplete || drainIncomplete) && !disposed && !activeSignal.aborted) armIdleFlush()
    }
    // Re-check the shared heartbeat on EVERY fire: if any location idled more
    // recently than the cooldown, re-arm for the remaining time instead of
    // flushing, so capture only runs once the whole machine has been quiet.
    // The heartbeat read yields, so a timer armed during that await must be
    // cleared here or it becomes uncancellable.
    const idleQuietThenFlush = async () => {
      if (disposed) return
      const hb = await readIdleHeartbeat()
      if (disposed) return
      const remaining = opt.idleCooldownMs - (Date.now() - hb)
      if (remaining > 0) {
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = setTimeout(() => {
          idleTimer = null
          void idleQuietThenFlush().catch((e) => console.error(stamp(), "idle cooldown check failed", e))
        }, remaining)
        return
      }
      await flushPendingIdle()
    }
    const armIdleFlush = () => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        idleTimer = null
        void idleQuietThenFlush().catch((e) => console.error(stamp(), "idle cooldown check failed", e))
      }, opt.idleCooldownMs)
    }
    // OpenCode sends session.execution.started once per turn, so a single touch at
    // turn start only defers capture to turn start + cooldown. While a turn is
    // running, keep rewriting the heartbeat on a timer. The interval must stay
    // below idleCooldownMs: idleQuietThenFlush re-arms only while
    // cooldown - (now - heartbeat) is positive, so an interval at or above the
    // cooldown lets the heartbeat age out inside the window and the deferral
    // silently fails. cooldown / 4 with a 50ms floor holds that invariant at both
    // test and deployed scales.
    const refreshRunningTurnHeartbeat = async () => {
      if (disposed) return
      const cutoff = Date.now() - opt.runningTurnMaxMs
      for (const [sessionID, startedAt] of runningTurns) {
        if (startedAt < cutoff) runningTurns.delete(sessionID)
      }
      if (!runningTurns.size) {
        if (runningTurnTimer) { clearInterval(runningTurnTimer); runningTurnTimer = null }
        return
      }
      await touchIdleHeartbeat()
    }
    const startRunningTurn = (sessionID) => {
      runningTurns.set(sessionID, Date.now())
      void touchIdleHeartbeat()
      if (runningTurnTimer || disposed) return
      runningTurnTimer = setInterval(() => {
        void refreshRunningTurnHeartbeat().catch((e) => console.error(stamp(), "running-turn heartbeat refresh failed", e))
      }, Math.max(50, Math.floor(opt.idleCooldownMs / 4)))
    }
    const endRunningTurn = (sessionID) => {
      runningTurns.delete(sessionID)
      if (runningTurns.size || !runningTurnTimer) return
      clearInterval(runningTurnTimer)
      runningTurnTimer = null
    }
    const contextBlock = async (topic, nonblocking = false) => {
      const args = ["context", "--topic", topic, "--level", opt.contextLevel, "--tokens", String(opt.contextTokens), "--format", "raw"]
      if (opt.trustedOnly) args.push("--trusted-only")
      const runContext = () => run(opt.kinBin, kinArgs(args), null, opt.contextTimeoutMs, directory, opt.env)
      let result
      try {
        if (nonblocking) {
          // Deferred-capture compaction must not wait behind an in-flight capture.
          // Read-only context may run unlocked, as withBoundedKinLock already permits.
          const held = await tryKinFileLock(kinLockDir, runContext)
          result = held === null ? await runContext() : held
        } else {
          result = await withBoundedKinLock(kinLockDir, runContext, opt.interactiveLockWaitMs)
        }
      } catch (error) {
        if (!nonblocking) throw error
        // Context injection is best-effort; lock acquisition failure must not suppress it.
        note("kin context lock failed", error.message)
        result = await runContext()
      }
      return result.status === "success" && result.stdout && !result.stdout.includes("No relevant context") ? result.stdout : ""
    }
    const eventMatchesLocation = async (event) => {
      let location = event.location
      const wrongDirectory = location?.directory && ctx.location.directory &&
        resolvePath(location.directory) !== resolvePath(ctx.location.directory)
      const wrongWorkspace = location?.workspaceID && ctx.location.workspaceID &&
        location.workspaceID !== ctx.location.workspaceID
      if (wrongDirectory || wrongWorkspace) {
        note("skipping event from another location", location.directory)
        return false
      }
      if (!location?.directory || (ctx.location.workspaceID && !location.workspaceID)) {
        const session = await ctx.session.get({ sessionID: event.data.sessionID })
        location = session?.location
      }
      if (!matchesLocation(location, ctx.location)) {
        note("skipping event with unresolved location", event.data.sessionID)
        return false
      }
      return true
    }

    await ctx.session.hook("context", async (event) => {
      if (!opt.prime || !event.sessionID) return
      if (!primed.has(event.sessionID)) {
        primed.set(event.sessionID, withBoundedKinLock(kinLockDir, () => run(
            opt.kinBin, kinArgs(["prime", "--for", "hook", "--tokens", String(opt.primeTokens)]),
            null, opt.primeTimeoutMs, directory, opt.env,
          ), opt.interactiveLockWaitMs))
      }
      const result = await primed.get(event.sessionID)
      if (result.status === "success" && result.stdout) event.system.push({ type: "text", text: result.stdout })
      else {
        const detail = [result.status !== "failure" ? result.status : "", result.error ||
          (result.status === "success" ? "empty output" : "")].filter(Boolean).join("; ")
        console.warn(`${stamp()} prime delivered no context for session ${event.sessionID}; ${detail}`)
      }
    })

    await ctx.session.hook("compaction", async (event) => {
      // The system prompt must match the context hook's byte for byte, or the model
      // server reprocesses the whole conversation. Reuse the prime, never start one:
      // anything specific to compaction goes at the end of the messages instead.
      const prime = await primed.get(event.sessionID)
      if (prime?.status === "success" && prime.stdout) event.system.push({ type: "text", text: prime.stdout })
      const { messages } = opt.captureOnCompact
        ? await capture(event.sessionID, true, opt.interactiveLockWaitMs)
        : await compactionSnapshot(event.sessionID).catch((error) => {
            console.error(stamp(), "compaction snapshot failed", event.sessionID, error)
            return { messages: [] }
          })
      const block = await contextBlock(conversationTopic(messages, fallbackTopic), !opt.captureOnCompact)
      if (block) {
        event.messages.push({
          role: "user",
          content: [{ type: "text", text: `Durable project memory from Kindex:\n\n${block}` }],
        })
      }
    })

    const controller = new AbortController()
    // Declared before the event loop: flushPendingIdle's drain reads it, and it
    // must exist before an event can arrive.
    const activeSignal = controller.signal
    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        try {
          const { type, data } = event
          if (type === "session.compaction.ended") {
            if (!await eventMatchesLocation(event)) continue
            note("compacted", data.sessionID)
            continue
          }
          if (type === "session.deleted") {
            const { sessionID } = data
            if (!sessionID) continue
            // Real session.deleted events carry no location; the per-project
            // journal store is the ownership scope in that case.
            const location = event.location
            if (location?.directory && ctx.location.directory &&
              resolvePath(location.directory) !== resolvePath(ctx.location.directory)) continue
            if (location?.workspaceID && ctx.location.workspaceID &&
              location.workspaceID !== ctx.location.workspaceID) continue
            // Must run before the tail capture and outside its catch: a deleted
            // session that stayed in runningTurns would hold the machine-wide
            // heartbeat for the full runningTurnMaxMs.
            endRunningTurn(sessionID)
            try {
              // A session deleted inside the cooldown would otherwise be dropped
              // by the pending set, so capture its recent turns before draining.
              // The read can fail (2.4.5 raises SessionNotFoundError for a gone
              // session), so it gets its own catch: the drain must run either way.
              if (pendingIdle.has(sessionID)) {
                pendingIdle.delete(sessionID)
                try {
                  await capture(sessionID, true)
                } catch (error) {
                  console.warn(`${stamp()} tail capture failed for deleted session ${sessionID}; draining journal`, error.message)
                }
              }
              const { failed, skipped } = await enqueue(sessionID, () =>
                // Last chance for this journal: it is removed as soon as this
                // returns without failure, so a chunk still in backoff has no
                // later pass and skipping it would drop it silently.
                flushStoredJournal({ store, sessionID, options: opt, runKin: kinAttempt, respectBackoff: false }))
              if (failed || skipped) {
                // On a skip the chunk is back to pending and the idle journal drain
                // can reach this journal later, so removing it here would drop a
                // capture that never ran.
                console.warn(`${stamp()} tail capture failed for deleted session ${sessionID}; journal retained`)
                continue
              }
              const drained = await store.read(sessionID)
              const dropped = drained.messages.reduce((n, item) => n + item.chunks.length, 0)
              await store.remove(sessionID)
              console.warn(`${stamp()} journal ${sessionID} dropped with ${dropped} chunk(s)`)
              note("journal removed", sessionID)
            } catch (error) {
              console.warn(`${stamp()} tail capture failed for deleted session ${data.sessionID}; journal retained`, error.message)
            }
            continue
          }
          if (type === "session.execution.started") {
            if (!opt.captureOnIdle || !data.sessionID) continue
            if (!await eventMatchesLocation(event)) continue
            // A turn that outlives the cooldown must keep deferring capture, so
            // turn start marks the machine busy without joining the pending set
            // or re-arming: the refresh timer keeps rewriting this heartbeat and
            // idleQuietThenFlush re-arms for the remaining time.
            startRunningTurn(data.sessionID)
            continue
          }
          if (type === "session.execution.succeeded" || type === "session.execution.failed" ||
            type === "session.execution.interrupted") {
            if (data.sessionID) endRunningTurn(data.sessionID)
            if (type !== "session.execution.succeeded") continue
          }
          if (!opt.captureOnIdle || type !== "session.execution.succeeded" || !data.sessionID) continue
          if (!await eventMatchesLocation(event)) continue
          if (opt.idleCooldownMs > 0) {
            void touchIdleHeartbeat()
            pendingIdle.add(data.sessionID)
            armIdleFlush()
            // Write the turns to disk now, without capturing: if OpenCode closes
            // inside the cooldown the pending set is gone, and sweepOnce can only
            // recover sessions that already have a journal file.
            void persistIdleSession(data.sessionID)
            note("idle debounced", data.sessionID)
            continue
          }
          await captureIdleSession(data.sessionID)
        } catch (error) {
          console.error(stamp(), "event processing failed", error)
        }
      }
    })().catch((error) => { if (!controller.signal.aborted) console.error(stamp(), "event subscription failed", error) })
    void sweepOnce({ ctx: { capture, signal: controller.signal, options: opt, location: ctx.location }, store })
      .catch((error) => { if (!controller.signal.aborted) console.error(stamp(), "startup sweep failed", error) })
    return () => {
      disposed = true
      if (idleTimer) clearTimeout(idleTimer)
      if (runningTurnTimer) clearInterval(runningTurnTimer)
      controller.abort()
    }
  },
})
