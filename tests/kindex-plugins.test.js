import assert from "node:assert/strict"
import { access, mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { mkdtemp } from "node:fs/promises"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join, dirname, basename } from "node:path"
import { test } from "node:test"

import "./plugin-loader.js"

const tempRoot = join(process.env.TMPDIR || tmpdir(), "opencode")
await mkdir(tempRoot, { recursive: true })
const root = await mkdtemp(join(tempRoot, "kindex-plugin-tests-"))
process.env.XDG_STATE_HOME = join(root, "state")
// Pinned: process.env.XDG_STATE_HOME is set once above and is never reassigned by any
// test. The real shared-state hazard is sharedStateHome below: tests that build stores on
// it enumerate each other's journals, so a startup sweep in one test can act on another
// test's store.
const sharedStateHome = join(root, "state")
process.env.KINDEX_POLICY_PATH = join(root, "policy.md")
await writeFile(process.env.KINDEX_POLICY_PATH, "policy one")

const [{
  serializeMessage, messageKey, needsFlush, createJournalStore, flushJournal, flushStoredJournal,
  chunkText,
}, { default: memoryPlugin }] = await Promise.all([
  import("../plugins/kindex-compaction/index.js"),
  import("../plugins/kindex-memory/index.js"),
])

const compactionPlugin = await import("../plugins/kindex-compaction/index.js")
const purgeJournal = compactionPlugin.purgeJournal ?? null
const sweepOnce = compactionPlugin.sweepOnce ?? null
// kinChain is module-scope state, but only withGlobalKinLock writes it and only kinAttempt
// calls that, so the chain is reachable only through setup() (index.js:116, 689). A gated kin
// child that never settles therefore poisons later tests only when it came from the BARE
// module handle's setup() — that is the test titled "never runs two kin children at once
// across plugin instances", the one test this call actually protects.
// Tests that inject runKin straight into flushJournal/flushStoredJournal never touch the
// chain, so their reset is inert; the calls are kept as defensive, per the house convention.
const resetKinLockForTests = compactionPlugin.resetKinLockForTests

// Module-scope state (idleTimer, pendingIdle, sweptLocations, liveSessions, kinChain) is
// per module instance. One shared instance lets a timer armed by one test fire inside the
// next test's spawn recorder, so every test that calls setup() loads its own instance.
const compactionUrl = (label) => `../plugins/kindex-compaction/index.js?instance=${label}`

const options = {
  dropRecentTurns: 0,
  chunkChars: 3400,
  maxChunks: 8,
  maxFlushChunks: 3,
}

const userMessage = (id, text) => ({ id, type: "user", text })
const eventFeed = () => {
  const queue = []
  const waiters = []
  let closed = false
  return {
    push(value) {
      const resolve = waiters.shift()
      if (resolve) resolve({ value, done: false })
      else queue.push(value)
    },
    subscribe({ signal }) {
      const close = () => {
        closed = true
        while (waiters.length) waiters.shift()({ done: true })
      }
      signal.addEventListener("abort", close, { once: true })
      return {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              if (queue.length) return { value: queue.shift(), done: false }
              if (closed) return { done: true }
              return new Promise((resolve) => waiters.push(resolve))
            },
            async return() { close(); return { done: true } },
          }
        },
      }
    },
  }
}

test.after(async () => rm(root, { recursive: true, force: true }))

test("serializes v2 user, assistant, completed tool, and compaction messages", () => {
  const text = serializeMessage(userMessage("u1", "question"))
  const response = serializeMessage({
    id: "a1",
    type: "assistant",
    content: [
      { type: "text", text: "answer" },
      { type: "tool", id: "t1", name: "search", state: {
        status: "completed",
        input: { query: "needle" },
        content: [{ type: "text", text: "tool result" }],
      } },
    ],
  })
  const summary = serializeMessage({
    id: "c1", type: "compaction", status: "completed", summary: "prior turns",
  })

  assert.match(text, /question/)
  assert.match(response, /answer/)
  assert.match(response, /tool result/)
  assert.match(summary, /prior turns/)
})

test("journals all source before a capped compaction attempt and retains it after restart", async () => {
  const store = createJournalStore(sharedStateHome, "/repo-one")
  const payload = "source-".repeat(2000)
  const messages = [userMessage("u1", "topic"), userMessage("u2", payload)]
  const attempted = []
  const first = await flushJournal({
    store, sessionID: "session-one", messages, options,
    includeRecent: true,
    runKin: async (text) => { attempted.push(text); return { status: "success", stdout: "staged" } },
  })

  assert.equal(first.attempted, options.maxFlushChunks)
  assert.equal(attempted.length, options.maxFlushChunks)
  assert.equal(first.journal.messages[1].source.includes(payload), true)
  assert.ok(first.journal.messages[1].chunks.some((chunk) => chunk.state === "pending"))
  assert.ok(first.journal.messages[1].chunks.some((chunk) => chunk.state === "staged"))

  const reloaded = await store.read("session-one")
  const confirmedChunks = new Set(attempted)
  const resumedAttempts = []
  const compactedHistory = [{
    id: "c1", type: "compaction", status: "completed", summary: "summary only",
  }]
  const second = await flushJournal({
    store, sessionID: "session-one", messages: compactedHistory, options,
    includeRecent: true,
    runKin: async (text) => {
      resumedAttempts.push(text)
      return { status: "success", stdout: "staged" }
    },
  })

  assert.equal(reloaded.messages[1].source.includes(payload), true)
  assert.equal(second.journal.messages[1].source.includes(payload), true)
  assert.ok(resumedAttempts.length > 0)
  assert.ok(resumedAttempts.every((text) => !confirmedChunks.has(text)))
})

test("stops after a failed middle chunk and retries it before later chunks", async () => {
  const store = createJournalStore(sharedStateHome, "/repo-two")
  const calls = []
  const payload = "chunk-source-".repeat(1000)
  const messages = [userMessage("u1", payload)]
  const first = await flushJournal({
    store, sessionID: "session-two", messages, options,
    includeRecent: true,
    runKin: async (text) => {
      calls.push(text)
      return calls.length === 2 ? { status: "failure", error: "temporary failure" } : { status: "success" }
    },
  })

  assert.equal(first.failed, true)
  assert.equal(calls.length, 2)
  assert.equal(first.journal.messages[0].chunks[0].state, "staged")
  assert.equal(first.journal.messages[0].chunks[1].state, "pending")
  assert.equal(first.journal.messages[0].chunks[2].attempts, 0)

  const retry = await flushJournal({
    store, sessionID: "session-two", messages, options,
    includeRecent: true,
    now: Date.now() + 60_000,
    runKin: async (text) => { calls.push(text); return { status: "success" } },
  })

  assert.equal(calls[2], calls[1])
  assert.equal(retry.journal.messages[0].chunks[1].state, "staged")
  assert.equal(retry.journal.messages[0].chunks[2].state, "staged")
})

test("keeps journal private and scopes it by project and session", async () => {
  const project = "/repo-private"
  const store = createJournalStore(sharedStateHome, project)
  const journal = await flushJournal({
    store, sessionID: "private-session", messages: [userMessage("u1", "private source")],
    options, includeRecent: true,
    runKin: async () => ({ status: "success" }),
  })
  const otherSession = await store.read("other-session")
  const otherProject = await createJournalStore(sharedStateHome, "/repo-other").read("private-session")
  const projectKey = createHash("sha256").update(project).digest("hex")
  const sessionKey = createHash("sha256").update("private-session").digest("hex")
  const projectDir = join(sharedStateHome, "opencode", "kindex-compaction", projectKey)
  const file = join(projectDir, `${sessionKey}.json`)

  assert.equal(otherSession.messages.length, 0)
  assert.equal(otherProject.messages.length, 0)
  assert.ok(journal.journal.messages.length > 0)
  assert.equal((await stat(projectDir)).mode & 0o777, 0o700)
  assert.equal((await stat(file)).mode & 0o777, 0o600)
})

test("does not attempt extraction or report success when durable journal write fails", async () => {
  let attempted = false
  const store = {
    async read() { return { version: 1, messages: [] } },
    async write() { throw new Error("disk unavailable") },
  }

  await assert.rejects(flushJournal({
    store,
    sessionID: "write-failure",
    messages: [userMessage("u1", "must be retained")],
    options,
    includeRecent: true,
    runKin: async () => { attempted = true; return { status: "success" } },
  }), /disk unavailable/)
  assert.equal(attempted, false)
})

test("continues handling idle events after one transient session-context failure", async () => {
  let contextCalls = 0
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-idle-transient-state-"))
  const feed = eventFeed()
  const messages = [userMessage("u1", "source after transient failure")]
  const ctx = {
    options: { ...options, prime: false, minCaptureChars: 0, dropRecentTurns: 0, stateRoot },
    location: { directory: root, workspaceID: "workspace-test", project: { directory: root } },
    session: {
      async context() {
        contextCalls++
        if (contextCalls === 1) throw new Error("transient session API failure")
        return messages
      },
      async hook() {},
    },
    event: { subscribe: (opts) => feed.subscribe(opts) },
  }
  const oldError = console.error
  console.error = () => {}
  try {
    const cleanup = await (await import(compactionUrl("idle-transient-context"))).default.setup(ctx)
    const store = createJournalStore(stateRoot, root)
    // The idle trigger is session.execution.succeeded (OpenCode 2.4.5 never emits session.idle).
    feed.push({
      type: "session.execution.succeeded",
      data: { sessionID: "transient-session" },
      location: { directory: root, workspaceID: "workspace-test" },
    })
    for (let i = 0; i < 20 && contextCalls < 1; i++) await new Promise((resolve) => setTimeout(resolve, 1))

    feed.push({
      type: "session.execution.succeeded",
      data: { sessionID: "transient-session" },
      location: { directory: root, workspaceID: "workspace-test" },
    })
    let journal = await store.read("transient-session")
    for (let i = 0; i < 100 && journal.messages.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2))
      journal = await store.read("transient-session")
    }

    assert.ok(contextCalls >= 3)
    assert.ok(journal.messages.some((item) => item.source.includes("source after transient failure")))
    await cleanup()
  } finally {
    console.error = oldError
  }
})

test("uses the active conversation topic for Kindex context and falls back only without one", async () => {
  const messagesBySession = new Map([
    ["topic-session", [
      userMessage("old-user", "old conversation topic"),
      { id: "c1", type: "compaction", status: "completed", summary: "earlier summary" },
      userMessage("u1", "Which decisions\n\nshould we preserve for this migration?"),
    ]],
    ["fallback-session", [{
      id: "a1", type: "assistant", content: [{ type: "text", text: "no user prompt exists" }],
    }]],
  ])
  const hooks = new Map()
  const contextCalls = []
  const readable = (value) => new ReadableStream({
    start(controller) {
      if (value) controller.enqueue(new TextEncoder().encode(value))
      controller.close()
    },
  })
  globalThis.Bun = {
    spawn(args) {
      if (args.includes("context")) contextCalls.push(args)
      return {
        stdout: readable("context found"),
        stderr: readable(""),
        exited: Promise.resolve(0),
        kill() {},
      }
    },
  }
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-topic-context-state-"))
  const ctx = {
    options: { ...options, prime: false, maxFlushChunks: 0, stateRoot },
    location: { directory: root, workspaceID: "workspace-test", project: { directory: root } },
    session: {
      async context({ sessionID }) { return messagesBySession.get(sessionID) },
      async hook(name, callback) { hooks.set(name, callback) },
    },
    event: { subscribe: (opts) => eventFeed().subscribe(opts) },
  }

  try {
    const cleanup = await (await import(compactionUrl("topic-context-fallback"))).default.setup(ctx)
    await hooks.get("compaction")({ sessionID: "topic-session", system: [], messages: [] })
    await hooks.get("compaction")({ sessionID: "fallback-session", system: [], messages: [] })

    const topicArgs = contextCalls[0]
    const fallbackArgs = contextCalls[1]
    assert.equal(topicArgs[topicArgs.indexOf("--topic") + 1], "Which decisions should we preserve for this migration?")
    assert.equal(fallbackArgs[fallbackArgs.indexOf("--topic") + 1], root.split("/").filter(Boolean).at(-1))
    await cleanup()
  } finally {
    delete globalThis.Bun
  }
})

test("runs Kindex from the current project directory rather than a subdirectory or canonical root", async () => {
  const projectDirectory = join(root, "worktree")
  const subdirectory = join(projectDirectory, "packages", "app")
  const canonicalDirectory = join(root, "main-checkout")
  const hooks = new Map()
  const spawned = []
  const readable = (value) => new ReadableStream({
    start(controller) {
      if (value) controller.enqueue(new TextEncoder().encode(value))
      controller.close()
    },
  })
  globalThis.Bun = {
    spawn(args, options) {
      spawned.push({ args, cwd: options.cwd })
      return {
        stdout: readable("context found"),
        stderr: readable(""),
        exited: Promise.resolve(0),
        kill() {},
      }
    },
  }
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-project-cwd-state-"))
  const ctx = {
    options: { ...options, prime: false, maxFlushChunks: 0, stateRoot },
    location: {
      directory: subdirectory,
      project: { id: "project-test", directory: projectDirectory, canonical: canonicalDirectory },
    },
    session: {
      async context() { return [userMessage("u1", "preserve this topic")] },
      async hook(name, callback) { hooks.set(name, callback) },
    },
    event: { subscribe: (opts) => eventFeed().subscribe(opts) },
  }

  try {
    const cleanup = await (await import(compactionUrl("project-directory-cwd"))).default.setup(ctx)
    await hooks.get("compaction")({ sessionID: "location-session", system: [], messages: [] })

    assert.equal(spawned.length, 1)
    assert.deepEqual(spawned[0].args.slice(1, 3), ["context", "--topic"])
    assert.equal(spawned[0].cwd, projectDirectory)
    assert.notEqual(spawned[0].cwd, subdirectory)
    assert.notEqual(spawned[0].cwd, canonicalDirectory)
    await cleanup()
  } finally {
    delete globalThis.Bun
  }
})

test("routes idle events by workspace and resolves missing ownership from the session", async () => {
  const currentDirectory = join(root, "worktree", "packages", "app")
  const projectDirectory = join(root, "worktree")
  const workspaceID = "workspace-a"
  const messages = new Map([
    ["wrong-directory", [userMessage("u1", "must not capture wrong directory")]],
    ["wrong-workspace", [userMessage("u2", "must not capture wrong workspace")]],
    ["matching-event", [userMessage("u3", "capture matching event owner")]],
    ["partial-event-location", [userMessage("u7", "capture event with resolved workspace")]],
    ["resolved-owner", [userMessage("u4", "capture resolved session owner")]],
    ["mismatched-session-owner", [userMessage("u5", "must not capture mismatched session owner")]],
    ["unresolved-owner", [userMessage("u6", "must not capture unresolved owner")]],
  ])
  const feed = eventFeed()
  const sessionLookups = []
  const kinCalls = []
  const readable = (value) => new ReadableStream({
    start(controller) {
      if (value) controller.enqueue(new TextEncoder().encode(value))
      controller.close()
    },
  })
  globalThis.Bun = {
    spawn(args, spawnOptions) {
      // globalThis.Bun is shared across tests and other instances fire sweeps off-cycle,
      // so only record children this instance actually owns.
      if (spawnOptions.cwd !== projectDirectory) return {
        stdout: readable(""), stderr: readable(""), exited: Promise.resolve(0), kill() {},
      }
      kinCalls.push({ args, cwd: spawnOptions.cwd })
      return {
        stdout: readable("staged"),
        stderr: readable(""),
        exited: Promise.resolve(0),
        kill() {},
      }
    },
  }
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-idle-route-state-"))
  const ctx = {
    options: { ...options, prime: false, minCaptureChars: 0, dropRecentTurns: 0, stateRoot },
    location: {
      directory: currentDirectory,
      workspaceID,
      project: { id: "route-test", directory: projectDirectory, canonical: join(root, "main") },
    },
    session: {
      async context({ sessionID }) { return messages.get(sessionID) },
      async get({ sessionID }) {
        sessionLookups.push(sessionID)
        if (sessionID === "unresolved-owner") return undefined
        return {
          location: {
            directory: currentDirectory,
            workspaceID: sessionID === "mismatched-session-owner" ? "workspace-b" : workspaceID,
          },
        }
      },
      async hook() {},
    },
    event: { subscribe: (opts) => feed.subscribe(opts) },
  }
  const store = createJournalStore(stateRoot, projectDirectory)

  try {
    const cleanup = await (await import(compactionUrl("idle-route-workspace"))).default.setup(ctx)
    const emit = (sessionID, location) => feed.push({
      type: "session.execution.succeeded",
      data: { sessionID },
      ...(location ? { location } : {}),
    })
    emit("wrong-directory", { directory: join(root, "other"), workspaceID })
    emit("wrong-workspace", { directory: currentDirectory, workspaceID: "workspace-b" })
    emit("matching-event", { directory: currentDirectory, workspaceID })
    emit("partial-event-location", { directory: currentDirectory })
    emit("resolved-owner")
    emit("mismatched-session-owner")
    emit("unresolved-owner")

    let matching = await store.read("matching-event")
    let partial = await store.read("partial-event-location")
    let resolved = await store.read("resolved-owner")
    for (let i = 0; i < 100 && (!matching.messages.length || !partial.messages.length || !resolved.messages.length || sessionLookups.length < 4); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      matching = await store.read("matching-event")
      partial = await store.read("partial-event-location")
      resolved = await store.read("resolved-owner")
    }

    assert.equal((await store.read("wrong-directory")).messages.length, 0)
    assert.equal((await store.read("wrong-workspace")).messages.length, 0)
    assert.equal((await store.read("mismatched-session-owner")).messages.length, 0)
    assert.equal((await store.read("unresolved-owner")).messages.length, 0)
    assert.ok(matching.messages.some((item) => item.source.includes("capture matching event owner")))
    assert.ok(partial.messages.some((item) => item.source.includes("capture event with resolved workspace")))
    assert.ok(resolved.messages.some((item) => item.source.includes("capture resolved session owner")))
    assert.deepEqual(sessionLookups, ["partial-event-location", "resolved-owner", "mismatched-session-owner", "unresolved-owner"])
    assert.equal(kinCalls.filter(({ args }) => args.includes("compact-hook")).length, 3)
    assert.ok(kinCalls.every(({ cwd }) => cwd === projectDirectory))
    await cleanup()
  } finally {
    delete globalThis.Bun
  }
})

test("compaction does not wait for an in-flight idle capture before it returns", async () => {
  // Superseded contract (the old "waits for active idle capture and journals new messages
  // before compaction continues"): compaction blocked on the capture's kin child. The
  // deployed contract is captureOnCompact false: compaction never captures inline, so it
  // returns promptly even while another capture for the same session is still running
  // (capture() queues per session, so an inline capture would block behind the in-flight
  // one). Red if compaction again captures inline — i.e. it does not return while the
  // gated child is still open. The bounded interactive-lock wait is covered by
  // "a compaction capture skips instead of waiting when the machine-wide kin lock is held".
  const messages = [userMessage("u1", "first pending message"), userMessage("u2", "recent message")]
  // Private state root: without it this instance inherits XDG_STATE_HOME = root/state and
  // shares root/state/opencode/kindex-compaction/.kin-lock with the later "re-probes kin
  // availability" test, whose memory plugin skips kin context while that directory exists.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-queued-capture-state-"))
  const hooks = new Map()
  const queue = []
  const waiters = []
  let markKinStarted
  const kinStarted = new Promise((resolve) => { markKinStarted = resolve })
  let releaseKin
  const kinGate = new Promise((resolve) => { releaseKin = resolve })
  let held = false
  const readable = (value) => new ReadableStream({
    start(controller) {
      if (value) controller.enqueue(new TextEncoder().encode(value))
      controller.close()
    },
  })
  globalThis.Bun = {
    spawn(args) {
      const hold = args.includes("compact-hook") && !held
      if (hold) {
        held = true
        markKinStarted()
      }
      return {
        stdout: readable(""),
        stderr: readable(""),
        exited: hold ? kinGate : Promise.resolve(0),
        kill() {},
      }
    },
  }
  const ctx = {
    options: {
      ...options,
      prime: false,
      minCaptureChars: 0,
      dropRecentTurns: 1,
      chunkTimeoutMs: 5000,
      // Deployed contract: compaction must not capture inline, so it returns without
      // touching the session capture queue at all.
      captureOnCompact: false,
      // Small so the hook returns quickly if capture is ever attempted; the default
      // (20000) would outlast the race bound below.
      interactiveLockWaitMs: 200,
      stateRoot,
    },
    // Own directory, so the journal this test writes for "queued-session" stays private:
    // the journal store is keyed by location.directory, and a sibling test that uses the
    // shared `root` would otherwise have its startup sweep consume this test's journal.
    location: {
      directory: join(root, "queued-capture"),
      workspaceID: "workspace-test",
      project: { directory: join(root, "queued-capture") },
    },
    session: {
      async context() { return messages },
      async hook(name, callback) { hooks.set(name, callback) },
    },
    event: {
      subscribe() {
        return {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                if (queue.length) return { value: queue.shift(), done: false }
                return new Promise((resolve) => waiters.push(resolve))
              },
              async return() { return { done: true } },
            }
          },
        }
      },
    },
  }

  let cleanup
  let hookCall
  const queuedMod = await import(compactionUrl("compaction-no-wait-idle"))
  try {
    cleanup = await queuedMod.default.setup(ctx)
    const idle = {
      type: "session.execution.succeeded",
      data: { sessionID: "queued-session" },
      location: { directory: join(root, "queued-capture"), workspaceID: "workspace-test" },
    }
    const waiting = waiters.shift()
    if (waiting) waiting({ value: idle, done: false })
    else queue.push(idle)
    await kinStarted

    messages.push(userMessage("u3", "arrived during active capture"))
    // Contract: with captureOnCompact false the hook performs no capture, so it returns
    // while the other capture's kin child is still open.
    hookCall = hooks.get("compaction")({
      sessionID: "queued-session",
      system: [],
      messages: [],
    })
    hookCall.catch(() => {})
    const outcome = await Promise.race([
      hookCall.then(() => "hook"),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 2000)),
    ])
    assert.equal(outcome, "hook",
      "criterion: compaction must return promptly while another capture for the same session is still running — it must not capture inline when captureOnCompact is false")
    assert.equal(held, true,
      "criterion: the gated idle capture's compact-hook child must still be unresolved when compaction returned")

    releaseKin(0)
    await hookCall
    await cleanup()
  } finally {
    // The finally is the only place that can release the gated kin child on a throw.
    // Leaving it pending parks a task on the module-scope kinChain forever and every
    // later test's kin call silently never runs. releaseKin must come first: nothing
    // before it may be able to throw.
    releaseKin(0)
    hookCall?.catch(() => {})
    await cleanup?.()
    queuedMod.resetKinLockForTests()
    delete globalThis.Bun
  }
})

const messageTexts = (event) =>
  event.messages.flatMap((message) => message.content.map((part) => String(part.text)))

test("reloads policy text and injects it for context and compaction hooks", async () => {
  const hooks = new Map()
  const fakeCtx = {
    options: {},
    location: { directory: root, workspaceID: "workspace-test", project: { directory: root } },
    session: {
      async hook(name, callback) { hooks.set(name, callback) },
    },
  }
  await memoryPlugin.setup(fakeCtx)

  const context = { system: [], sessionID: "policy-session" }
  await hooks.get("context")(context)
  assert.ok(context.system.some((part) => part.text === "policy one"))

  await writeFile(process.env.KINDEX_POLICY_PATH, "policy two")
  await utimes(process.env.KINDEX_POLICY_PATH, new Date(Date.now() + 2_000), new Date(Date.now() + 2_000))
  const compaction = { system: [], messages: [], sessionID: "policy-session" }
  await hooks.get("compaction")(compaction)
  assert.ok(compaction.system.some((part) => part.text === "policy two"))
})

test("re-probes kin availability at compaction after a failed startup probe", async () => {
  const hooks = new Map()
  const commands = []
  let probeCount = 0
  const child = (stdout, code) => ({
    stdout: { text: async () => stdout },
    exited: Promise.resolve(code),
    kill() {},
  })
  globalThis.Bun = {
    spawn(args) {
      commands.push(args)
      if (args[1] === "--version") {
        probeCount++
        return probeCount > 1 ? child("kin 1.2.3", 0) : child("", 1)
      }
      return child("decisions: ship the plugin", 0)
    },
  }

  try {
    await memoryPlugin.setup({
      options: {},
      location: { directory: root, workspaceID: "ws-probe", project: { directory: root } },
      session: { async hook(name, callback) { hooks.set(name, callback) } },
    })
    assert.equal(probeCount, 1)

    const compaction = { sessionID: "probe-session", system: [], messages: [] }
    await hooks.get("compaction")(compaction)
    assert.equal(probeCount, 2)
    assert.ok(commands.some((args) => args[0] === "kin" && args[1] === "context"))
    assert.ok(messageTexts(compaction).some((text) => text.includes("decisions: ship the plugin")))

    await hooks.get("compaction")({ sessionID: "probe-session", system: [], messages: [] })
    assert.equal(probeCount, 2)
  } finally {
    delete globalThis.Bun
  }
})

test("scores the idle gate against the new delta and pending retries instead of full history", () => {
  const gate = { minCaptureChars: 6000 }
  const long = userMessage("u-old", "x".repeat(7000))
  const longText = serializeMessage(long)
  const small = userMessage("u-new", "tiny follow-up")
  const captured = { version: 1, messages: [{
    key: messageKey(long, longText), id: "u-old", source: longText,
    chunks: [{ body: longText, state: "staged", attempts: 1, nextAttemptAt: 0 }],
  }] }

  assert.equal(needsFlush([long, small], captured, gate), false)
  captured.messages[0].chunks[0].state = "pending"
  assert.equal(needsFlush([long, small], captured, gate), true)

  captured.messages[0].chunks[0].state = "staged"
  assert.equal(needsFlush([long, small], { version: 1, messages: [] }, gate), true)
  const boundary = [
    { id: "c1", type: "compaction", status: "completed", summary: "short summary" },
    small,
  ]
  assert.equal(needsFlush([long, ...boundary], { version: 1, messages: [] }, gate), false)
})

test("routes idle captures through chunkTimeoutMs and compact captures through compactChunkTimeoutMs", async () => {
  // chunkTimeoutMs is the deployed value, read from opencode.json (kindex-compaction
  // options). compactChunkTimeoutMs is deliberately different so the two branches of the
  // selection in flushJournal hand kin distinguishable numbers; its value carries no
  // meaning beyond "not 240000".
  const DEPLOYED_CHUNK_TIMEOUT_MS = 240000
  const COMPACT_CHUNK_TIMEOUT_MS = 60_000
  // Superseded half of "routes compaction captures through the short chunk timeout and
  // idle captures through the long one": with captureOnCompact false there is no
  // compaction-triggered flush left to route. The idle half is the keep-property.
  //
  // This pins the ROUTING RULE, not the deployed outcome. Deployment sets both options to
  // 240000, so a misrouting is currently harmless in production — which is exactly why the
  // branch needs a test: with equal values nothing would notice it rotting, and the moment
  // the two diverge the misroute becomes real. Distinct fixture values make the branch
  // observable.
  // Red if either side stops passing its own option to kin — an inverted branch, a
  // hardcoded default, or a different option (contextTimeoutMs, primeTimeoutMs) leaking
  // onto either capture.
  const store = createJournalStore(sharedStateHome, "/repo-timeouts")
  const opts = {
    ...options,
    chunkTimeoutMs: DEPLOYED_CHUNK_TIMEOUT_MS,
    compactChunkTimeoutMs: COMPACT_CHUNK_TIMEOUT_MS,
  }
  const timeouts = []
  const runKin = async (text, timeoutMs) => { timeouts.push(timeoutMs); return { status: "success" } }

  await flushJournal({
    store, sessionID: "timeout-session",
    messages: [userMessage("u1", "idle capture")],
    options: opts, includeRecent: false, runKin,
  })
  await flushJournal({
    store, sessionID: "timeout-session",
    messages: [userMessage("u2", "compact capture")],
    options: opts, includeRecent: true, runKin,
  })

  assert.deepEqual(timeouts, [DEPLOYED_CHUNK_TIMEOUT_MS, COMPACT_CHUNK_TIMEOUT_MS])
})

test("prunes captured payloads below the live boundary but keeps dedup keys", async () => {
  const store = createJournalStore(sharedStateHome, "/repo-prune")
  const old = userMessage("u-old", "history that was already captured")
  const first = await flushJournal({
    store, sessionID: "prune-session", messages: [old], options, includeRecent: true,
    runKin: async () => ({ status: "success" }),
  })
  assert.ok(first.journal.messages[0].source)

  const boundary = { id: "c1", type: "compaction", status: "completed", summary: "new window" }
  await flushJournal({
    store, sessionID: "prune-session",
    messages: [boundary, userMessage("u-new", "after boundary")],
    options, includeRecent: true, runKin: async () => ({ status: "success" }),
  })
  const journal = await store.read("prune-session")
  const pruned = journal.messages.find((item) => item.id === "u-old")

  assert.equal(pruned.source, undefined)
  assert.ok(pruned.key)
  assert.ok(pruned.chunks.every((chunk) => chunk.body === undefined))
  assert.ok(journal.messages.find((item) => item.id === "u-new").source.includes("after boundary"))
})

test("does not recapture replayed messages after a revert regresses the boundary", async () => {
  const store = createJournalStore(sharedStateHome, "/repo-revert")
  const old = userMessage("u-old", "captured before the revert")
  const mid = userMessage("u-mid", "captured after compaction")
  await flushJournal({
    store, sessionID: "revert-session", messages: [old], options, includeRecent: true,
    runKin: async () => ({ status: "success" }),
  })
  const boundary = { id: "c1", type: "compaction", status: "completed", summary: "summary" }
  await flushJournal({
    store, sessionID: "revert-session", messages: [boundary, mid], options, includeRecent: true,
    runKin: async () => ({ status: "success" }),
  })

  const calls = []
  await flushJournal({
    store, sessionID: "revert-session", messages: [old, mid], options, includeRecent: true,
    runKin: async (text) => { calls.push(text); return { status: "success" } },
  })

  assert.equal(calls.length, 0)
})

test("flushes the tail and garbage-collects the journal when a session is deleted", async () => {
  const projectDirectory = join(root, "delete-proj")
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-delete-tail-state-"))
  const store = createJournalStore(stateRoot, projectDirectory)
  const seed = (sessionID, messages = [userMessage("u-seed", `seeded ${sessionID}`)]) => flushJournal({
    store, sessionID, messages,
    options, includeRecent: true, runKin: async () => ({ status: "failure", error: "kin down" }),
  })
  await seed("gone-session")
  await seed("foreign-session")
  await seed("failed-session", [userMessage("u-bad", "undeliverable tail message")])
  assert.ok((await store.read("gone-session")).messages.length > 0)

  const feed = eventFeed()
  const spawned = []
  const readable = (value) => new ReadableStream({
    start(controller) {
      if (value) controller.enqueue(new TextEncoder().encode(value))
      controller.close()
    },
  })
  globalThis.Bun = {
    spawn(args, spawnOptions) {
      spawned.push(args)
      const undeliverable = spawnOptions?.stdin
        && new TextDecoder().decode(spawnOptions.stdin).includes("undeliverable")
      return {
        stdout: readable(undeliverable ? "" : "staged"),
        stderr: readable(undeliverable ? "kin down" : ""),
        exited: Promise.resolve(undeliverable ? 1 : 0),
        kill() {},
      }
    },
  }
  const ctx = {
    options: { ...options, prime: false, chunkTimeoutMs: 5000, compactChunkTimeoutMs: 1000, stateRoot },
    location: { directory: projectDirectory, workspaceID: "ws-delete", project: { directory: projectDirectory } },
    session: {
      async context() {
        throw new Error("session context must not be read for deleted sessions")
      },
      async get() {
        throw new Error("session lookup must not run for deleted sessions")
      },
      async hook() {},
    },
    event: { subscribe: (opts) => feed.subscribe(opts) },
  }

  const warnings = []
  const realWarn = console.warn
  console.warn = (...args) => { warnings.push(args.join(" ")) }
  try {
    const cleanup = await (await import(compactionUrl("delete-tail-gc-journal"))).default.setup(ctx)
    feed.push({
      type: "session.deleted", data: { sessionID: "foreign-session" },
      location: { directory: join(root, "elsewhere"), workspaceID: "ws-delete" },
    })
    feed.push({
      type: "session.deleted", data: { sessionID: "failed-session" },
      location: { directory: projectDirectory, workspaceID: "ws-delete" },
    })
    feed.push({ type: "session.deleted", data: { sessionID: "gone-session" } })
    const file = join(store.dir, `${createHash("sha256").update("gone-session").digest("hex")}.json`)
    const failedFile = join(store.dir, `${createHash("sha256").update("failed-session").digest("hex")}.json`)
    let retained = { messages: [] }
    for (let i = 0; i < 100; i++) {
      try { await access(file) } catch { break }
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    for (let i = 0; i < 100; i++) {
      retained = await store.read("failed-session")
      if (retained.messages.some((item) => item.id === "u-bad")) break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }

    await assert.rejects(access(file))
    assert.ok(retained.messages.some((item) =>
      item.id === "u-bad" && item.chunks.some((chunk) => chunk.state === "pending")
    ))
    await access(failedFile)
    assert.equal(spawned.filter((args) => args.includes("compact-hook")).length, 2)
    assert.equal((await store.read("foreign-session")).messages.length, 1)
    const droppedLines = await waitForLog(warnings, /gone-session.*dropped/,
      "criterion 8: the deleted-session drain")
    assert.ok(droppedLines.length >= 1,
      "criterion 8: the deleted-session drain removed a journal with no unconditional log line")
    await cleanup()
  } finally {
    console.warn = realWarn
    delete globalThis.Bun
  }
})

test("sweeps stale startup journals for this location and leaves fresh ones alone", async () => {
  const projectDirectory = join(root, "sweep-proj")
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-sweep-stale-state-"))
  const store = createJournalStore(stateRoot, projectDirectory)
  await mkdir(store.dir, { recursive: true, mode: 0o700 })
  const seedFile = async (sessionID, mtime) => {
    const file = join(store.dir, `${createHash("sha256").update(sessionID).digest("hex")}.json`)
    await writeFile(file, JSON.stringify({ version: 1, messages: [], session: sessionID }))
    await utimes(file, mtime, mtime)
  }
  const twoDaysAgo = new Date(Date.now() - 48 * 3600 * 1000)
  await seedFile("sweep-stale", twoDaysAgo)
  await seedFile("sweep-fresh", new Date())
  await writeFile(join(store.dir, "corrupt.json"), "{not json")

  const feed = eventFeed()
  const spawned = []
  const readable = (value) => new ReadableStream({
    start(controller) {
      if (value) controller.enqueue(new TextEncoder().encode(value))
      controller.close()
    },
  })
  globalThis.Bun = {
    spawn(args) {
      spawned.push(args)
      return {
        stdout: readable("staged"), stderr: readable(""), exited: Promise.resolve(0), kill() {},
      }
    },
  }
  const ctx = {
    options: {
      ...options, dropRecentTurns: 2, prime: false,
      chunkTimeoutMs: 5000, compactChunkTimeoutMs: 1000, stateRoot,
    },
    location: { directory: projectDirectory, workspaceID: "ws-sweep", project: { directory: projectDirectory } },
    session: {
      async context({ sessionID }) {
        if (sessionID === "sweep-stale") return [userMessage("u-tail", "tail lost to quiet exit")]
        if (sessionID === "sweep-fresh") return [userMessage("u-live", "still in progress")]
        throw new Error(`unexpected context read for ${sessionID}`)
      },
      async hook() {},
    },
    event: { subscribe: (opts) => feed.subscribe(opts) },
  }

  try {
    const cleanup = await (await import(compactionUrl("sweep-stale-startup-journals"))).default.setup(ctx)
    for (let i = 0; i < 100 && !spawned.some((args) => args.includes("compact-hook")); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    let stale = await store.read("sweep-stale")
    for (let i = 0; i < 100 && !stale.messages.some((item) => item.chunks.every((chunk) => chunk.state === "staged")); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      stale = await store.read("sweep-stale")
    }

    assert.ok(stale.messages.some((item) => item.source.includes("tail lost to quiet exit")))
    assert.equal((await store.read("sweep-fresh")).messages.length, 0)
    assert.equal(spawned.filter((args) => args.includes("compact-hook")).length, 1)
    await cleanup()
  } finally {
    delete globalThis.Bun
  }
})

test("parses the staged count from real kin stdout", async () => {
  const projectDirectory = join(root, "staged-stdout-proj")
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-staged-stdout-state-"))
  const store = createJournalStore(stateRoot, projectDirectory)
  await mkdir(store.dir, { recursive: true, mode: 0o700 })
  const payload = "payload staged through real stdout"
  const text = `session\n\n${payload}`
  await writeFile(
    join(store.dir, `${createHash("sha256").update("spawn-staged-session").digest("hex")}.json`),
    JSON.stringify({
      version: 1,
      messages: [{
        key: messageKey({ id: "u1" }, text), id: "u1", source: text, topic: "session",
        chunks: [{ body: payload, state: "pending", attempts: 0, nextAttemptAt: 0 }],
      }],
      session: "spawn-staged-session",
    }),
  )

  const spawned = []
  const feed = eventFeed()
  const readable = (value) => new ReadableStream({
    start(controller) {
      if (value) controller.enqueue(new TextEncoder().encode(value))
      controller.close()
    },
  })
  globalThis.Bun = {
    spawn(args, spawnOptions) {
      spawned.push({ args, input: new TextDecoder().decode(spawnOptions.stdin) })
      return {
        stdout: readable("# Kindex: staged 3\nhook output"),
        stderr: readable(""),
        exited: Promise.resolve(0),
        kill() {},
      }
    },
  }
  const ctx = {
    options: { ...options, prime: false, chunkTimeoutMs: 5000, compactChunkTimeoutMs: 1000, stateRoot },
    location: { directory: projectDirectory, workspaceID: "ws-staged", project: { directory: projectDirectory } },
    session: {
      async context() { return [] },
      async hook() {},
    },
    event: { subscribe: (opts) => feed.subscribe(opts) },
  }

  try {
    const cleanup = await (await import(compactionUrl("spawn-staged-count"))).default.setup(ctx)
    let journal = await store.read("spawn-staged-session")
    for (let i = 0; i < 100 && !("kinStaged" in journal.messages[0].chunks[0]); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      journal = await store.read("spawn-staged-session")
    }
    const chunk = journal.messages[0].chunks[0]

    assert.equal(chunk.kinStaged, 3)
    assert.equal(spawned.length, 1)
    assert.equal(spawned[0].input, text)
    await cleanup()
  } finally {
    delete globalThis.Bun
  }
})

test("records the staged count reported by kin on the chunk", async () => {
  const store = createJournalStore(sharedStateHome, "/repo-staged")
  const first = await flushJournal({
    store, sessionID: "staged-session",
    messages: [userMessage("u1", "payload reporting a staged count")],
    options, includeRecent: true,
    runKin: async () => ({ status: "success", exit: 0, durationMs: 42, staged: 3 }),
  })
  const chunk = first.journal.messages[0].chunks[0]

  assert.equal(chunk.kinStaged, 3)
  assert.equal(chunk.kinExit, 0)
  assert.equal(chunk.kinDurationMs, 42)
  assert.equal(chunk.state, "staged")
})

test("a success without a staged line leaves the chunk unparseable", async () => {
  // Criterion 2. Regression this catches: success-without-line mapped to "empty", which
  // mislabels output the plugin could not parse. Red if the chunk state is anything other
  // than "unparseable" after a kin run that exits 0 with stdout lacking "# Kindex: staged
  // N". Driven through the real spawn path so the stdout parsing seam is exercised, not a
  // hand-built runKin result.
  const projectDirectory = join(root, "unparseable-stdout-proj")
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-unparseable-stdout-state-"))
  const store = createJournalStore(stateRoot, projectDirectory)
  const text = `session\n\n${"payload kin accepts with unparseable stdout"}`
  await seedJournal(store, "unparseable-stdout-session", [{
    key: messageKey({ id: "u1" }, text), id: "u1", source: text, topic: "session",
    // Pending and due, and the gate runs with minCaptureChars 0: the idle gate opens
    // on the due retry, so kin actually runs for this chunk.
    chunks: [{ body: text, state: "pending", attempts: 0, nextAttemptAt: 0 }],
  }])

  const spawned = spawnRecorder("hook output without the staged line", 0)
  const feed = eventFeed()
  feed.push({
    type: "session.execution.succeeded", data: { sessionID: "unparseable-stdout-session" },
    location: { directory: projectDirectory, workspaceID: "ws-unparseable" },
  })
  const ctx = {
    options: { ...options, prime: false, minCaptureChars: 0, dropRecentTurns: 0,
      chunkTimeoutMs: 5000, compactChunkTimeoutMs: 1000, stateRoot },
    location: { directory: projectDirectory, workspaceID: "ws-unparseable", project: { directory: projectDirectory } },
    session: { async context() { return [] }, async hook() {} },
    event: { subscribe: (opts) => feed.subscribe(opts) },
  }

  try {
    const cleanup = await (await import(compactionUrl("unparseable-stdout"))).default.setup(ctx)
    const settled = await waitFor(async () => {
      const journal = await store.read("unparseable-stdout-session")
      return journal.messages.some((item) => item.chunks.every((chunk) =>
        chunk.state !== "pending" && chunk.state !== "inflight"))
    })
    const chunk = (await store.read("unparseable-stdout-session")).messages[0].chunks[0]

    assert.equal(settled, true, "the unparseable-stdout flush never settled")
    assert.equal(compactHookCalls(spawned), 1)
    assert.equal(chunk.state, "unparseable")
    assert.equal(chunk.kinStaged, null)
    await cleanup()
  } finally {
    delete globalThis.Bun
  }
})

test("a kin run that fails keeps the chunk pending with lastError and exponential backoff", async () => {
  // Criterion 4 (keep-property): failure semantics are unchanged by the rename. Red if a
  // nonzero exit or a timeout no longer returns the chunk to "pending", drops lastError, or
  // stops doubling nextAttemptAt with the attempt count.
  const store = createJournalStore(sharedStateHome, "/repo-failure-keep")
  const messages = [userMessage("u1", "payload behind a failing kin")]
  const first = await flushJournal({
    store, sessionID: "failure-keep-session", messages,
    options, includeRecent: true,
    runKin: async () => ({ status: "failure", error: "kin exited 1", exit: 1, durationMs: 10, staged: null }),
  })
  const failed = first.journal.messages[0].chunks[0]

  assert.equal(failed.state, "pending")
  assert.equal(failed.lastError, "kin exited 1")
  assert.ok(failed.nextAttemptAt > Date.now() - 5_000, "a failed chunk has no backoff delay")
  const firstDelay = failed.nextAttemptAt - Date.now()

  const second = await flushJournal({
    store, sessionID: "failure-keep-session", messages,
    options, includeRecent: true, now: Date.now() + firstDelay,
    runKin: async () => ({ status: "failure", error: "timed out", exit: null, durationMs: 10, staged: null }),
  })
  const retried = second.journal.messages[0].chunks[0]

  assert.equal(retried.state, "pending")
  assert.equal(retried.lastError, "timed out")
  assert.ok(retried.nextAttemptAt - (Date.now() + firstDelay) > firstDelay,
    "the second failure did not lengthen the backoff window (exponential backoff lost)")
})

test("retains the payload of an unparseable chunk through later flushes", async () => {
  const store = createJournalStore(sharedStateHome, "/repo-empty-retain")
  const payload = "payload that must survive the prune pass"
  const first = await flushJournal({
    store, sessionID: "empty-retain-session", messages: [userMessage("u-old", payload)],
    options, includeRecent: true,
    runKin: async () => ({ status: "success", exit: 0, durationMs: 10, stdout: "hook output without the staged line", staged: null }),
  })

  const boundary = { id: "c1", type: "compaction", status: "completed", summary: "new window" }
  await flushJournal({
    store, sessionID: "empty-retain-session",
    messages: [boundary, userMessage("u-new", "after boundary")],
    options, includeRecent: true,
    runKin: async () => ({ status: "success", exit: 0, durationMs: 10, staged: 1 }),
  })
  const retained = (await store.read("empty-retain-session")).messages.find((item) => item.id === "u-old")

  assert.equal(retained.chunks[0].state, "unparseable")
  // ACCEPTANCE criterion 1: "unparseable" is out of TERMINAL_BODY_STATES because a
  // zero-capture run is an upstream extraction truncation, not a verdict on the content.
  // collectTerminalBodies must skip the chunk's body, and because not every sibling is
  // terminal, the message source stays too. Red if "unparseable" is added back to the
  // set literal — the prune pass then deletes both the body and the source.
  assert.equal(first.journal.messages[0].chunks[0].body.includes(payload), true)
  assert.equal(retained.chunks[0].body.includes(payload), true)
  assert.ok(retained.source !== undefined,
    "an unparseable chunk's message source was pruned, but zero-capture is not a verdict")
})

test("does not retry an unparseable chunk on a subsequent flush", async () => {
  // Criterion 3 (never retried). Regression this catches: "unparseable" left out of the
  // terminal set, so kin re-runs a 20-second LLM call forever for output it cannot parse.
  // Red if a subsequent flush or the stored-tail retry pass attempts the chunk again.
  const store = createJournalStore(sharedStateHome, "/repo-unparseable-retry")
  const messages = [userMessage("u1", "already reported unparseable")]
  const first = await flushJournal({
    store, sessionID: "unparseable-retry-session", messages,
    options, includeRecent: true,
    runKin: async () => ({ status: "success", exit: 0, durationMs: 10, stdout: "hook output without the staged line", staged: null }),
  })
  assert.equal(first.journal.messages[0].chunks[0].state, "unparseable")

  const calls = []
  const second = await flushJournal({
    store, sessionID: "unparseable-retry-session", messages,
    options, includeRecent: true, now: Date.now() + 60_000,
    runKin: async (text) => { calls.push(text); return { status: "success", exit: 0, durationMs: 10, staged: 1 } },
  })
  const tail = await flushStoredJournal({
    store, sessionID: "unparseable-retry-session", options,
    runKin: async (text) => { calls.push(text); return { status: "success", exit: 0, durationMs: 10, staged: 1 } },
  })

  assert.equal(second.attempted, 0)
  assert.equal(tail.attempted, 0)
  assert.equal(calls.length, 0)
  assert.equal((await store.read("unparseable-retry-session")).messages[0].chunks[0].state, "unparseable")
})

const readableStream = (value) => new ReadableStream({
  start(controller) {
    if (value) controller.enqueue(new TextEncoder().encode(value))
    controller.close()
  },
})

const spawnRecorder = (stdout = "staged", code = 0) => {
  const spawned = []
  globalThis.Bun = {
    spawn(args, spawnOptions) {
      spawned.push({ args, cwd: spawnOptions?.cwd, input:
        spawnOptions?.stdin instanceof Uint8Array ? new TextDecoder().decode(spawnOptions.stdin) : null })
      return {
        stdout: readableStream(stdout),
        stderr: readableStream(code === 0 ? "" : "kin down"),
        exited: Promise.resolve(code),
        kill() {},
      }
    },
  }
  return spawned
}

const compactHookCalls = (spawned) => spawned.filter(({ args }) => args.includes("compact-hook")).length

const seedJournal = async (store, sessionID, messages) => {
  await mkdir(store.dir, { recursive: true, mode: 0o700 })
  const file = join(store.dir, `${createHash("sha256").update(sessionID).digest("hex")}.json`)
  await writeFile(file, JSON.stringify({ version: 1, messages, session: sessionID }))
  return file
}

const waitFor = async (predicate, attempts = 200, delayMs = 5) => {
  for (let i = 0; i < attempts; i++) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, delayMs))
  }
  return false
}

// The plugin writes its log lines from an async path, so an assertion that reads a captured
// array once can run before the line lands. Poll the array instead.
const waitForLog = async (lines, pattern, label) => {
  const found = await waitFor(() => lines.some((line) => pattern.test(line)))
  assert.ok(found, `${label}: never logged ${pattern} (captured=${JSON.stringify(lines)})`)
  return lines.filter((line) => pattern.test(line))
}

// A test that performs real capture must not leave a flush running: the spawn seam is the
// shared globalThis.Bun, which the next test replaces, so a late spawn lands in that test's
// recorder and corrupts its count. Settled means no chunk is inflight and none is due; the
// terminal states (staged, unparseable, empty, abandoned) count as settled.
const waitForDrain = async (store, sessionID, label) => {
  const drained = await waitFor(async () => {
    const journal = await store.read(sessionID)
    return !journal.messages.some((item) => item.chunks.some((chunk) =>
      chunk.state === "inflight" || (chunk.state === "pending" && chunk.nextAttemptAt <= Date.now())))
  })
  assert.equal(drained, true, `${label} never settled before the test ended`)
}

const DAY_MS = 24 * 3600 * 1000

// Holds the machine-wide .kin-lock the way a competing OpenCode process would: the
// directory exists and stays gone-until-released, so a caller waiting on it gives up
// after its own wait budget instead of acquiring it.
const holdKinLock = async (stateRoot) => {
  const lockDir = compactionPlugin.kinLockDirFor(stateRoot)
  await mkdir(dirname(lockDir), { recursive: true })
  await mkdir(lockDir)
  return () => rm(lockDir, { recursive: true, force: true })
}

test("idle gate ignores a pending backlog and stays closed across a fresh store instance", async () => {
  // Regression this catches: an idle gate that treats "thousands of chunks pending" as
  // work to do. Red if a session.execution.succeeded for an already-captured session issues any
  // compact-hook spawn, or if the captured-content watermark lives only in memory so a
  // fresh store/module instance re-captures the same content.
  const projectDirectory = join(root, "gate-backlog-proj")
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-gate-backlog-state-"))
  const store = createJournalStore(stateRoot, projectDirectory)
  const backlog = Array.from({ length: 2000 }, (_, index) => ({
    key: `backlog-${index}`, id: `b${index}`, source: `backlog source ${index}`, topic: "backlog",
    chunks: [{
      body: `backlog body ${index}`, state: "pending", attempts: 1,
      nextAttemptAt: Date.now() + 3_600_000, firstSeenAt: Date.now(),
    }],
  }))
  await seedJournal(store, "gate-backlog-session", backlog)

  const captured = [userMessage("u1", "already captured content")]
  const capturedText = serializeMessage(captured[0])
  await seedJournal(store, "gate-captured-marker", [{
    key: messageKey(captured[0], capturedText), id: "u1", source: capturedText, topic: "gate backlog",
    chunks: [{
      body: capturedText, state: "pending", attempts: 1,
      nextAttemptAt: Date.now() + 3_600_000, firstSeenAt: Date.now(),
    }],
  }])
  const spawned = spawnRecorder()
  const feed = eventFeed()
  feed.push({
    type: "session.execution.succeeded", data: { sessionID: "gate-captured-marker" },
    location: { directory: projectDirectory, workspaceID: "ws-gate" },
  })
  const ctx = {
    options: { ...options, prime: false, minCaptureChars: 0, dropRecentTurns: 0, stateRoot },
    location: { directory: projectDirectory, workspaceID: "ws-gate", project: { directory: projectDirectory } },
    session: {
      async context({ sessionID }) {
        if (sessionID !== "gate-captured-marker") throw new Error(`unexpected context read for ${sessionID}`)
        return captured
      },
      async hook() {},
    },
    event: { subscribe: (opts) => feed.subscribe(opts) },
  }
  assert.equal(needsFlush(captured, await store.read("gate-captured-marker"), { minCaptureChars: 0 }), true,
    "fixture is wrong: the gate already reports no new content, so zero kin proves nothing")
  try {
    const cleanup = await (await import(compactionUrl("idle-gate-backlog-watermark"))).default.setup(ctx)
    const gateClosed = await waitFor(async () => compactHookCalls(spawned) === 0 &&
      (await store.read("gate-captured-marker")).messages.some((item) => item.captured === true))
    assert.equal(gateClosed, true, "idle did not record the captured-content watermark")
    assert.equal(compactHookCalls(spawned), 0)

    const freshStore = createJournalStore(stateRoot, projectDirectory)
    const journal = await freshStore.read("gate-captured-marker")
    assert.ok(needsFlush(captured, journal, { minCaptureChars: 0 }) === false,
      "the watermark is memory-only: a fresh store instance still reports uncaptured content")
    await cleanup()
  } finally {
    delete globalThis.Bun
  }
})

test("idle still runs a bounded retry pass for already-due pending chunks", async () => {
  // Regression this catches: an idle gate so strict it silently stops real capture, or a
  // retry pass that ignores the per-event cap and replays the whole backlog in one event.
  // Red if a session with no new content but already-due pending chunks performs zero kin
  // work, or if the pass size is anything other than exactly options.maxChunks.
  const store = createJournalStore(sharedStateHome, "/repo-gate-retry")
  const message = userMessage("u1", "due retry payload")
  const text = serializeMessage(message)
  // Seeded deliberately ABOVE the cap: with fewer due chunks than options.maxChunks the
  // equality below is unreachable, and a pass that ignored the cap could not be told
  // apart from a correct one.
  await seedJournal(store, "gate-retry-session", [{
    key: messageKey(message, text), id: "u1", source: text, topic: "due retry payload",
    chunks: Array.from({ length: 12 }, (_, index) => ({
      body: `due chunk ${index}`, state: "pending", attempts: 1, nextAttemptAt: 0,
      firstSeenAt: Date.now(),
    })),
  }])
  const calls = []
  const result = await flushJournal({
    store, sessionID: "gate-retry-session", messages: [message],
    options,
    includeRecent: false, runKin: async (input) => { calls.push(input); return { status: "success", staged: 1 } },
  })
  // 12 chunks are due and options.maxChunks is 8, so the correct pass size is exactly the
  // cap. Equality is the only assertion here that can fail: the premise (the retry pass
  // ran at all) plus the exact cap bound together mean a pass that skipped work, ran the
  // full backlog, or off-by-one'd past the limit all go red.
  assert.equal(calls.length, options.maxChunks,
    `the retry pass must attempt exactly the per-event cap (12 chunks due, cap ${options.maxChunks}), got ${calls.length}`)
  assert.equal(result.attempted, options.maxChunks,
    `the retry pass must report exactly the per-event cap, got ${result.attempted}`)
})

test("the stale-journal sweep runs at most once per process", async () => {
  // Regression this catches: a sweep that re-runs on every setup() call, so each new
  // plugin instance replays the whole backlog. Red if two setup() calls in one process
  // spawn compact-hook work for the same stale journal twice. setup() builds a fresh
  // store on every call, so the guard has to key on the location, not the store.
  const projectDirectory = join(root, "sweep-once-proj")
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-sweep-once-state-"))
  const store = createJournalStore(stateRoot, projectDirectory)
  const stale = new Date(Date.now() - 48 * 3600 * 1000)
  await seedJournal(store, "sweep-once-session", [{
    key: "sweep-once-1", id: "u-tail", source: "tail lost to a quiet exit", topic: "sweep once",
    chunks: [{ body: "tail lost to a quiet exit", state: "pending", attempts: 0, nextAttemptAt: 0 }],
  }])
  const file = join(store.dir, `${createHash("sha256").update("sweep-once-session").digest("hex")}.json`)
  await utimes(file, stale, stale)

  const spawned = spawnRecorder()
  const ctx = {
    options: { ...options, dropRecentTurns: 0, prime: false, chunkTimeoutMs: 5000, compactChunkTimeoutMs: 1000, stateRoot },
    location: { directory: projectDirectory, workspaceID: "ws-sweep-once", project: { directory: projectDirectory } },
    session: {
      async context({ sessionID }) {
        if (sessionID !== "sweep-once-session") throw new Error(`unexpected context read for ${sessionID}`)
        return []
      },
      async hook() {},
    },
    event: { subscribe: (opts) => eventFeed().subscribe(opts) },
  }
  const otherDirectory = join(root, "sweep-once-other-proj")
  const otherCtx = {
    ...ctx,
    location: { directory: otherDirectory, workspaceID: "ws-sweep-once-other", project: { directory: otherDirectory } },
  }
  const otherStore = createJournalStore(sharedStateHome, otherDirectory)
  // sweptLocations is module-scope, so the sweepOnce probe and the setup() calls must
  // come from ONE module instance — a bare-export probe would consume the once-guard of
  // a different instance and the setup() half would prove nothing. The top-level bare
  // sweepOnce is shadowed here on purpose; the tests that use it do not call setup().
  const mod = await import(compactionUrl("sweep-once-per-process"))
  const { sweepOnce } = mod
  try {
    assert.ok(sweepOnce, "sweepOnce must be exported — criterion 2 (sweep once per location)")
    // Seam check: the guard has to actually suppress a second pass, otherwise the
    // behavioural check below can pass vacuously (a first pass that succeeds leaves the
    // stale journal terminal, so a re-sweep would spawn nothing anyway).
    const probe = await sweepOnce({ ctx: otherCtx, store: otherStore })
    assert.equal(probe.swept, true, "an unswept location must sweep")
    const again = await sweepOnce({ ctx: otherCtx, store: otherStore })
    assert.equal(again.swept, false, "the same location swept twice in one process")
    const plugin = mod.default
    const first = await plugin.setup(ctx)
    const swept = await waitFor(async () => compactHookCalls(spawned) > 0)
    assert.equal(swept, true, "the sweep never ran for a stale journal")
    const second = await plugin.setup(ctx)
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(compactHookCalls(spawned), 1,
      "a second setup() in the same process replayed the same stale journal")
    await first()
    await second()
  } finally {
    delete globalThis.Bun
  }
})

test("the startup sweep processes at most the 50 oldest journals", async () => {
  // Regression this catches: the per-sweep journal cap at index.js:176
  // (.sort(by mtime).slice(0, 50)). Deleting that slice killed zero tests before this one
  // existed, so an unbounded sweep — which replays the entire week-old backlog through
  // the LLM on every process start — passes green.
  //
  // Both halves must hold, and each has its own falsifier:
  //   - 51 journals handed to capture  -> the cap was removed or raised.
  //   - the 50 captured are not the 50 oldest -> the sort direction or the slice side was
  //     flipped, i.e. a cap that starves the OLDEST backlog instead of the newest. That is
  //     a different bug, so the set equality below is required, not just the count.
  //
  // Journals are seeded with seedJournal (a direct file write), never through this
  // process's store.write: liveSessions (index.js:73) hides anything this process wrote
  // from store.list, so a write-seeded journal would make the sweep see nothing and the
  // test would pass vacuously. The location directory is used by no other test because
  // sweptLocations (index.js:80) marks a location swept for the life of the process.
  const projectDirectory = join(root, "sweep-cap-proj")
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-sweep-cap-state-"))
  const store = createJournalStore(stateRoot, projectDirectory)
  const TOTAL = 51
  const CAP = 50
  // Distinct, strictly increasing mtimes, all older than sweepStaleMs below, so the
  // ordering under test is the file mtime and nothing else can reorder the list.
  const base = Date.now() - 3 * DAY_MS
  const files = []
  for (let i = 0; i < TOTAL; i++) {
    const sessionID = `sweep-cap-session-${i}`
    const file = await seedJournal(store, sessionID, [{
      key: `sweep-cap-${i}`, id: "u-tail", source: `backlog tail ${i}`, topic: "sweep cap",
      chunks: [{ body: `backlog tail ${i}`, state: "pending", attempts: 0, nextAttemptAt: 0 }],
    }])
    // Oldest mtime first, so session 0 is the oldest journal and TOTAL-1 the newest.
    const mtime = new Date(base + i * 1000)
    await utimes(file, mtime, mtime)
    files.push({ sessionID, mtimeMs: mtime.getTime() })
  }

  const captured = []
  const opt = { ...options, dropRecentTurns: 0, prime: false, sweepStaleMs: 60_000 }
  // No try/finally: this sweep is awaited inline, touches no timers, and replaces no
  // globalThis.Bun, so there is nothing to release if an assertion throws.
  const ctx = {
    options: opt,
    location: { directory: projectDirectory, workspaceID: "ws-sweep-cap", project: { directory: projectDirectory } },
    capture: async (sessionID) => { captured.push(sessionID) },
  }
  assert.ok(sweepOnce, "sweepOnce must be exported — the sweep cap is only observable through it")
  const result = await sweepOnce({ ctx, store })
  assert.equal(result.swept, true, "test premise: the location must sweep on its first pass")
  // Premise: store.list actually saw the seeded backlog. Without this, a seeding
  // mistake (e.g. a write-seeded journal hidden by liveSessions) would satisfy both
  // assertions below with zero captures.
  assert.equal((await store.list()).length, TOTAL,
    "test premise: the sweep must see more journals than the cap, or the cap is unobservable")
  assert.ok(captured.length <= CAP,
    `the sweep handed ${captured.length} journals to capture; the cap is ${CAP}`)
  const oldest = files.slice(0, CAP).map(({ sessionID }) => sessionID).sort()
  assert.deepEqual(captured.slice().sort(), oldest,
    "the sweep must capture the 50 oldest journals; a different set means the cap keeps the wrong end of the backlog")
})

test("a pending chunk past the age threshold is abandoned without silencing its journal", async () => {
  // Regression this catches: an endless backfill that replays week-old chunks, AND the
  // blast radius the user rejected — a journal-level sticky flag that also silenced
  // capture of fresh content. Red if the aged chunk is still sent to kin, if its state is
  // not the terminal "abandoned", if a journal-level flag is consulted (a journal-level
  // abandonment returns early, so the second flush below performs zero kin for the young
  // due chunk), or if the transition is not logged.
  const store = createJournalStore(sharedStateHome, "/repo-abandon-age")
  const now = Date.now()
  await seedJournal(store, "abandon-age-session", [{
    key: "abandon-age-1", id: "u-old", source: "eight day old backlog", topic: "abandon age",
    chunks: [{
      body: "eight day old backlog", state: "pending", attempts: 3,
      nextAttemptAt: 0, firstSeenAt: now - 8 * DAY_MS,
    }],
  }, {
    // A young, due chunk in the SAME journal: per-chunk abandonment must still retry it.
    key: "abandon-age-2", id: "u-young", source: "fresh due chunk", topic: "abandon age",
    chunks: [{
      body: "fresh due chunk", state: "pending", attempts: 0,
      nextAttemptAt: 0, firstSeenAt: now - 60_000,
    }],
  }])

  const logged = []
  const oldWarn = console.warn
  console.warn = (...args) => logged.push(args.join(" "))
  try {
    const calls = []
    // Fails on purpose: a success would take the young chunk to "staged" in this flush,
    // leaving the second flush below nothing to attempt. A failure returns it to pending
    // with a two-second backoff, which now + 1h then clears.
    const runKin = async (input) => { calls.push(input); return { status: "failure", error: "kin down" } }
    const result = await flushStoredJournal({
      store, sessionID: "abandon-age-session",
      options: { ...options, abandonAfterMs: 7 * DAY_MS, abandonAfterChunks: 256 },
      runKin, now,
    })
    const journal = await store.read("abandon-age-session")

    assert.equal(calls.some((input) => input.includes("eight day old backlog")), false,
      "kin was invoked for a chunk older than abandonAfterMs")
    assert.equal(journal.messages[0].chunks[0].state, "abandoned",
      "the aged pending chunk did not transition to the terminal abandoned state")
    assert.equal(result.attempted, 1,
      "the aged chunk took the whole flush with it instead of being skipped per chunk")
    const abandoned = await waitForLog(logged, /abandon-age-session/,
      "the abandonment transition")
    assert.ok(abandoned.some((line) => /\b1\b/.test(line)),
      "the abandonment transition emitted no unconditional log naming the journal and count 1")

    // No journal-level flag: a second flush of the same journal must still perform kin for
    // the non-abandoned due chunk. A sticky journal flag returns { attempted: 0 } here.
    // now is pushed past the backoff the first flush's failure path just wrote on it.
    const second = await flushStoredJournal({
      store, sessionID: "abandon-age-session",
      options: { ...options, abandonAfterMs: 7 * DAY_MS, abandonAfterChunks: 256 },
      runKin, now: now + 3_600_000,
    })
    assert.equal(second.attempted, 1,
      "a journal containing an abandoned chunk stopped retrying its other due chunks")
    assert.equal(journal.abandoned, undefined,
      "abandonment was recorded as a journal-level flag instead of per chunk")
  } finally {
    console.warn = oldWarn
  }
})

test("a legacy journal with no per-chunk firstSeenAt abandons on journal age", async () => {
  // Regression this catches: the age check reading ONLY chunk.firstSeenAt. Chunks written
  // by the previous plugin version never carried that field, so a small legacy backlog
  // (fewer than abandonAfterChunks pending) is replayed on every process start forever.
  // Red if the age fallback to journal.createdAt is removed: with no chunk firstSeenAt,
  // oldest stays Infinity and the age branch cannot fire, so every legacy pending chunk
  // stays pending and kin runs for it.
  const store = createJournalStore(sharedStateHome, "/repo-abandon-legacy-age")
  const now = Date.now()
  // createdAt is stamped by hand to reproduce a journal written before the field existed.
  // The three chunks are the legacy shape the previous plugin version wrote: no
  // firstSeenAt, no capturedAt.
  const file = await seedJournal(store, "abandon-legacy-age-session", [{
    key: "abandon-legacy-1", id: "u-legacy", source: "legacy backlog", topic: "abandon legacy age",
    chunks: [{ body: "legacy backlog", state: "pending", attempts: 1, nextAttemptAt: now + 3_600_000 }],
  }, {
    key: "abandon-legacy-2", id: "u-legacy-2", source: "legacy backlog two", topic: "abandon legacy age",
    chunks: [{ body: "legacy backlog two", state: "pending", attempts: 1, nextAttemptAt: now + 3_600_000 }],
  }, {
    key: "abandon-legacy-3", id: "u-legacy-3", source: "legacy backlog three", topic: "abandon legacy age",
    chunks: [{ body: "legacy backlog three", state: "pending", attempts: 1, nextAttemptAt: now + 3_600_000 }],
  }])
  const seeded = JSON.parse(await readFile(file, "utf8"))
  await writeFile(file, JSON.stringify({ ...seeded, createdAt: now - 8 * DAY_MS }))

  const logged = []
  const oldWarn = console.warn
  console.warn = (...args) => logged.push(args.join(" "))
  try {
    const spawned = spawnRecorder()
    const calls = []
    const result = await flushStoredJournal({
      store, sessionID: "abandon-legacy-age-session",
      options: { ...options, abandonAfterMs: 7 * DAY_MS, abandonAfterChunks: 256 },
      runKin: async (input) => { calls.push(input); return { status: "success", staged: 1 } },
      now,
    })
    const journal = await store.read("abandon-legacy-age-session")

    assert.equal(compactHookCalls(spawned), 0)
    assert.equal(calls.length, 0)
    assert.equal(result.attempted, 0)
    assert.deepEqual(journal.messages.map((item) => item.chunks[0].state),
      ["abandoned", "abandoned", "abandoned"],
      "legacy pending chunks were not transitioned to the terminal abandoned state")
    assert.equal(journal.abandoned, undefined,
      "abandonment was recorded as a journal-level flag instead of per chunk")
    assert.equal(journal.createdAt, now - 8 * DAY_MS,
      "the creation stamp refreshed on write, so an actively replayed backlog never ages out")
    const abandoned = await waitForLog(logged, /abandon-legacy-age-session/,
      "the abandonment transition")
    assert.ok(abandoned.some((line) => /\b3\b/.test(line)),
      "the abandonment transition emitted no unconditional log naming the journal and count 3")
  } finally {
    console.warn = oldWarn
    delete globalThis.Bun
  }
})

test("a backlog past the pending-count threshold abandons the oldest excess chunks", async () => {
  // Regression this catches: a 3,020-chunk backlog being replayed at ~25s per chunk with no
  // user activity. Red if the oldest excess pending chunks are still sent to kin, if the
  // newest abandonAfterChunks pending chunks are also abandoned (the user kept the newest
  // work on purpose), or if the transition is not logged.
  //
  // abandonAfterChunks is shrunk to 3 so the fixture stays small; the age branch is
  // disabled (abandonAfterMs far in the future) so the count branch is the only one that
  // can fire, which pins this test to criterion 3's count rule.
  const store = createJournalStore(sharedStateHome, "/repo-abandon-count")
  const now = Date.now()
  await seedJournal(store, "abandon-count-session", Array.from({ length: 6 }, (_, index) => ({
    key: `abandon-count-${index}`, id: `u${index}`, source: `pending body ${index}`, topic: "abandon count",
    chunks: [{
      // index 0 is the oldest, index 5 the newest.
      body: `pending body ${index}`, state: "pending", attempts: 1,
      nextAttemptAt: 0, firstSeenAt: now - (6 - index) * DAY_MS,
    }],
  })))

  const logged = []
  const oldWarn = console.warn
  console.warn = (...args) => logged.push(args.join(" "))
  try {
    const calls = []
    const result = await flushStoredJournal({
      store, sessionID: "abandon-count-session",
      options: { ...options, abandonAfterMs: 3650 * DAY_MS, abandonAfterChunks: 3 },
      runKin: async (input) => { calls.push(input); return { status: "success", staged: 1 } },
      now,
    })
    const journal = await store.read("abandon-count-session")
    const states = journal.messages.map((item) => item.chunks[0].state)
    const kinBodies = calls.map((input) => input.slice(input.indexOf("\n\n") + 2))

    assert.deepEqual(states.slice(0, 3), ["abandoned", "abandoned", "abandoned"],
      "the oldest excess pending chunks were not transitioned to the terminal abandoned state")
    assert.deepEqual(states.slice(3), ["staged", "staged", "staged"],
      "the newest abandonAfterChunks chunks were abandoned instead of attempted to completion")
    assert.equal(kinBodies.some((body) => /^pending body [012]$/.test(body)), false,
      "kin was invoked for an abandoned oldest-excess chunk")
    assert.equal(result.attempted, 3,
      "the flush did not proceed with the newest eligible chunks after abandoning the excess")
    assert.equal(journal.abandoned, undefined,
      "abandonment was recorded as a journal-level flag instead of per chunk")
    const abandoned = await waitForLog(logged, /abandon-count-session/,
      "the abandonment batch")
    assert.ok(abandoned.some((line) => /\b3\b/.test(line)),
      "the abandonment batch emitted no unconditional log naming the journal and count 3")
  } finally {
    console.warn = oldWarn
  }
})

test("abandonment never gates the reset of an aged inflight chunk", async () => {
  // Regression this catches: an abandonment check placed ahead of the inflight reset, so a
  // crashed chunk stays inflight forever. Red if an aged inflight chunk in a journal whose
  // aged pending sibling is abandoned is left in the inflight state.
  const store = createJournalStore(sharedStateHome, "/repo-abandon-inflight")
  const now = Date.now()
  await seedJournal(store, "abandon-inflight-session", [{
    key: "abandon-inflight-1", id: "u-crash", source: "chunk orphaned by a crash", topic: "abandon inflight",
    chunks: [{
      body: "chunk orphaned by a crash", state: "inflight", attempts: 2, nextAttemptAt: 0,
      lastAttemptAt: now - 10 * DAY_MS, firstSeenAt: now - 10 * DAY_MS,
    }],
  }, {
    // Aged pending sibling: under per-chunk abandonment this one becomes "abandoned", but
    // it must not stop the aged inflight chunk above from being reset.
    key: "abandon-inflight-2", id: "u-aged", source: "aged pending backlog", topic: "abandon inflight",
    chunks: [{
      body: "aged pending backlog", state: "pending", attempts: 2, nextAttemptAt: 0,
      firstSeenAt: now - 10 * DAY_MS,
    }],
  }])

  const calls = []
  await flushStoredJournal({
    store, sessionID: "abandon-inflight-session",
    options: { ...options, abandonAfterMs: 7 * DAY_MS, abandonAfterChunks: 256, compactChunkTimeoutMs: 90_000 },
    runKin: async (input) => { calls.push(input); return { status: "success", staged: 1 } },
    now,
  })
  const journal = await store.read("abandon-inflight-session")

  assert.equal(journal.messages[0].chunks[0].state, "staged",
    "an aged inflight chunk was left inflight because abandonment was evaluated first")
  assert.equal(journal.messages[1].chunks[0].state, "abandoned",
    "the aged pending sibling was not transitioned to the terminal abandoned state")
  assert.equal(calls.length, 0,
    "kin ran for a chunk of this journal instead of the aged pending one being abandoned")
})

test("unparseable chunk bodies survive because zero-capture is not a verdict", async () => {
  // ACCEPTANCE criterion 1 (body retention) + criterion 3 (staged still pruned).
  // Regression this catches: "unparseable" back in TERMINAL_BODY_STATES, so a run that
  // staged nothing — an upstream extraction truncation, not a verdict — destroys the only
  // copy of material a fixed extractor could still capture. Red if the unparseable chunk
  // loses its body, or if the staged sibling keeps its body, or if the pending sibling
  // loses its body.
  const store = createJournalStore(sharedStateHome, "/repo-body-gc-unparseable")
  const payload = "body that must survive on the unparseable chunk"
  const stagedPayload = "body that must be collected from the staged chunk"
  const first = await flushJournal({
    store, sessionID: "body-gc-unparseable-session", messages: [userMessage("u1", payload)],
    options, includeRecent: true,
    runKin: async () => ({ status: "success", exit: 0, durationMs: 10, stdout: "hook output without the staged line", staged: null }),
  })
  assert.equal(first.journal.messages[0].chunks[0].state, "unparseable")
  // A staged sibling pins the other half of the rule: still terminal, still pruned.
  first.journal.messages[0].chunks.push({
    body: stagedPayload, state: "staged", attempts: 1, nextAttemptAt: 0,
  })
  // Held in backoff so it stays pending across the flush: this test is about body GC not
  // touching a still-pending chunk, not about whether the sibling is due.
  first.journal.messages[0].chunks.push({
    body: payload, state: "pending", attempts: 1, nextAttemptAt: Date.now() + 3_600_000,
  })
  await store.write("body-gc-unparseable-session", first.journal)

  const boundary = { id: "c1", type: "compaction", status: "completed", summary: "new window" }
  await flushJournal({
    store, sessionID: "body-gc-unparseable-session", messages: [boundary, userMessage("u-new", "after boundary")],
    options, includeRecent: true,
    runKin: async () => ({ status: "success", exit: 0, durationMs: 10, staged: 1 }),
  })
  const pruned = (await store.read("body-gc-unparseable-session")).messages.find((item) => item.id === "u1")

  assert.equal(pruned.chunks[0].state, "unparseable")
  assert.ok(String(pruned.chunks[0].body).includes(payload),
    "an unparseable chunk's body was pruned, but a zero-capture run is not a verdict on the content")
  assert.equal(pruned.chunks[1].state, "staged")
  assert.equal(pruned.chunks[1].body, undefined,
    "a staged chunk kept its body, so the terminal prune rule was lost")
  assert.equal(pruned.chunks[2].state, "pending")
  assert.equal(pruned.chunks[2].body, payload,
    "body GC collected the body of a chunk that is still pending")
})

test("a legacy journal with unknown chunks is treated exactly like staged", async () => {
  // Criterion 5 (backward compatibility). Regression this catches: the rename drops the
  // legacy "unknown" state from the terminal/body-GC sets, so journals written by the old
  // plugin version are re-run through kin or pinned in memory forever. Red if a loaded
  // unknown chunk is retried, keeps its body past the prune boundary, or crashes the read.
  const store = createJournalStore(sharedStateHome, "/repo-legacy-unknown")
  const payload = "legacy chunk written by the previous plugin version"
  await seedJournal(store, "legacy-unknown-session", [{
    key: "legacy-unknown-1", id: "u-legacy", source: payload, topic: "legacy unknown",
    chunks: [{ body: payload, state: "unknown", attempts: 1, nextAttemptAt: 0 }],
  }])

  const calls = []
  const runKin = async (input) => { calls.push(input); return { status: "success", staged: 1 } }
  const result = await flushStoredJournal({ store, sessionID: "legacy-unknown-session", options, runKin })
  assert.equal(result.attempted, 0, "a legacy unknown chunk was retried instead of staying terminal")
  assert.equal(calls.length, 0)

  const journal = await store.read("legacy-unknown-session")
  assert.equal(journal.messages[0].chunks[0].state, "unknown",
    "a legacy unknown chunk was rewritten into another state on load")

  const boundary = { id: "c1", type: "compaction", status: "completed", summary: "new window" }
  await flushJournal({
    store, sessionID: "legacy-unknown-session", messages: [boundary, userMessage("u-new", "after boundary")],
    options, includeRecent: true, runKin,
  })
  const pruned = (await store.read("legacy-unknown-session")).messages.find((item) => item.id === "u-legacy")

  assert.equal(pruned.chunks[0].body, undefined,
    "a legacy unknown chunk kept its body, so it is not body-GC eligible like staged")
  assert.equal(pruned.source, undefined,
    "a message whose chunks are all legacy unknown stayed source-pinned past the boundary")
})
test("staged chunk bodies are garbage-collected even beside a pending sibling", async () => {
  // Regression this catches: body GC that only fires when every sibling is terminal, so
  // one permanently pending chunk pins the whole message body forever. Red if the staged
  // chunk keeps its body, or if the pending sibling loses its body.
  const store = createJournalStore(sharedStateHome, "/repo-body-gc")
  const payload = "body that must be collected from the staged chunk"
  const first = await flushJournal({
    store, sessionID: "body-gc-session", messages: [userMessage("u1", payload)],
    options, includeRecent: true,
    runKin: async () => ({ status: "success", exit: 0, durationMs: 10, staged: 1 }),
  })
  assert.equal(first.journal.messages[0].chunks[0].state, "staged")
  // The sibling must be PENDING: collectTerminalBodies collects every terminal chunk of a
  // message, so an all-terminal message keeps nothing — an unparseable sibling is retained
  // by design (zero-capture is not a verdict, ACCEPTANCE criterion 1), which made the old
  // fixture's retention expectation wrong. The discriminating
  // behavior is per-chunk GC beside a still-live sibling: the staged body goes, the
  // pending body stays. Red if GC waits for all-terminal (staged body pinned) or sweeps
  // the pending sibling's body.
  first.journal.messages[0].chunks.push({
    body: payload, state: "pending", attempts: 1, nextAttemptAt: Date.now() + 3_600_000,
  })
  await store.write("body-gc-session", first.journal)

  const boundary = { id: "c1", type: "compaction", status: "completed", summary: "new window" }
  await flushJournal({
    store, sessionID: "body-gc-session", messages: [boundary, userMessage("u-new", "after boundary")],
    options, includeRecent: true,
    runKin: async () => ({ status: "success", exit: 0, durationMs: 10, staged: 1 }),
  })
  const pruned = (await store.read("body-gc-session")).messages.find((item) => item.id === "u1")

  assert.equal(pruned.chunks[0].state, "staged")
  assert.equal(pruned.chunks[0].body, undefined)
  assert.equal(pruned.chunks[1].state, "pending")
  assert.equal(pruned.chunks[1].body, payload)
})

test("abandoned chunk bodies are garbage-collected even beside a pending sibling", async () => {
  // Regression this catches: terminal body GC that still only recognises "staged", so an
  // abandoned backlog keeps its 4MB bodies forever (criterion 4's amended terminal set).
  // Red if the abandoned chunk keeps its body, or if the pending sibling loses its body.
  const store = createJournalStore(sharedStateHome, "/repo-body-gc-abandoned")
  const payload = "body that must be collected from the abandoned chunk"
  const first = await flushJournal({
    store, sessionID: "body-gc-abandoned-session", messages: [userMessage("u1", payload)],
    options, includeRecent: true,
    runKin: async () => ({ status: "success", exit: 0, durationMs: 10, staged: 1 }),
  })
  // Hand-set the post-abandonment steady state: one terminal abandoned chunk, one chunk
  // still pending, in the same message.
  first.journal.messages[0].chunks[0].state = "abandoned"
  // Held in backoff so it stays pending across the flush: this test is about body GC not
  // touching a still-pending chunk, not about whether the sibling is due.
  first.journal.messages[0].chunks.push({
    body: payload, state: "pending", attempts: 1, nextAttemptAt: Date.now() + 3_600_000,
  })
  await store.write("body-gc-abandoned-session", first.journal)

  const boundary = { id: "c1", type: "compaction", status: "completed", summary: "new window" }
  await flushJournal({
    store, sessionID: "body-gc-abandoned-session", messages: [boundary, userMessage("u-new", "after boundary")],
    options: { ...options, abandonAfterMs: 3650 * DAY_MS, abandonAfterChunks: 256 }, includeRecent: true,
    runKin: async () => ({ status: "success", exit: 0, durationMs: 10, staged: 1 }),
  })
  const pruned = (await store.read("body-gc-abandoned-session")).messages.find((item) => item.id === "u1")

  assert.equal(pruned.chunks[0].state, "abandoned")
  assert.equal(pruned.chunks[0].body, undefined,
    "an abandoned chunk kept its body, so an abandoned backlog holds its payloads forever")
  assert.equal(pruned.chunks[1].state, "pending")
  assert.equal(pruned.chunks[1].body, payload,
    "body GC collected the body of a chunk that is still pending")
})

test("a body-GC batch emits one unconditional log naming the journal and count", async () => {
  // Regression this catches: observability routed through the debug-gated note(), so a
  // production process silently deletes bodies. Red if no console.warn line names the
  // journal and the collected count with debug off.
  const store = createJournalStore(sharedStateHome, "/repo-body-gc-log")
  const payload = "collected body payload"
  await flushJournal({
    store, sessionID: "body-gc-log-session", messages: [userMessage("u1", payload)],
    options, includeRecent: true,
    runKin: async () => ({ status: "success", exit: 0, durationMs: 10, staged: 1 }),
  })

  const logged = []
  const oldWarn = console.warn
  console.warn = (...args) => logged.push(args.join(" "))
  try {
    const boundary = { id: "c1", type: "compaction", status: "completed", summary: "new window" }
    await flushJournal({
      store, sessionID: "body-gc-log-session", messages: [boundary, userMessage("u-new", "after boundary")],
      options, includeRecent: true,
      runKin: async () => ({ status: "success", exit: 0, durationMs: 10, staged: 1 }),
    })
  } finally {
    console.warn = oldWarn
  }
  const garbageCollected = await waitForLog(logged, /body-gc-log-session/,
    "the body-GC batch")
  assert.ok(garbageCollected.some((line) => /\b1\b/.test(line)),
    "the body-GC batch emitted no unconditional log naming the journal and count 1")
})

test("purge resets an aged inflight chunk and a later flush cannot resurrect the journal", async () => {
  // Regression this catches: purge bypassing the per-session queue (interleaving with a
  // flush) or a later flush writing back a stale in-memory copy. Red if purge leaves the
  // aged inflight chunk inflight, or if the flush after purge recreates the journal file.
  const store = createJournalStore(sharedStateHome, "/repo-purge")
  const now = Date.now()
  await seedJournal(store, "purge-session", [{
    key: "purge-1", id: "u-crash", source: "chunk orphaned inflight", topic: "purge",
    chunks: [{
      body: "chunk orphaned inflight", state: "inflight", attempts: 1, nextAttemptAt: 0,
      lastAttemptAt: now - 10 * 60_000,
    }],
  }])
  const file = join(store.dir, `${createHash("sha256").update("purge-session").digest("hex")}.json`)

  assert.ok(purgeJournal, "purgeJournal must be exported — criterion 5 (serialized, irreversible purge)")
  const purged = await purgeJournal({
    store, sessionID: "purge-session",
    options: { ...options, compactChunkTimeoutMs: 90_000 }, now,
  })
  assert.equal(purged.reset, 1)
  await assert.rejects(access(file))

  await flushJournal({
    store, sessionID: "purge-session", messages: [],
    options, includeRecent: true,
    runKin: async () => ({ status: "success", staged: 1 }), now: now + 60_000,
  })
  await assert.rejects(access(file), "a flush recreated the purged journal from a stale in-memory copy")
})

test("purge is serialized behind an in-flight flush for the same session", async () => {
  // Regression this catches: purge running outside the per-session queue, so it deletes
  // the journal while a flush holds a copy of it. Red if purge resolves before the flush
  // that started first, i.e. the two interleave.
  const store = createJournalStore(sharedStateHome, "/repo-purge-queue")
  let releaseKin
  const kinGate = new Promise((resolve) => { releaseKin = resolve })
  let markKinStarted
  const kinStarted = new Promise((resolve) => { markKinStarted = resolve })
  let flushPromise
  let purgePromise
  try {
    flushPromise = flushJournal({
      store, sessionID: "purge-queue-session", messages: [userMessage("u1", "payload under active capture")],
      options, includeRecent: true,
      runKin: async () => { markKinStarted(); await kinGate; return { status: "success", staged: 1 } },
    })
    await kinStarted

    let purgeFinished = false
    assert.ok(purgeJournal, "purgeJournal must be exported — criterion 5 (purge runs through the per-session queue)")
    purgePromise = purgeJournal({
      store, sessionID: "purge-queue-session",
      options: { ...options, compactChunkTimeoutMs: 90_000 },
      // The per-session queue lives inside setup(); the purge seam must expose it so purge
      // and an in-flight flush contend for the same lane. Shape is implementer's choice.
      enqueue: (sessionID, task) => {
        const previous = flushPromise
        const current = previous.catch(() => {}).then(task)
        return current
      },
    }).then(() => { purgeFinished = true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(purgeFinished, false, "purge ran while a flush for the same session was in flight")

    releaseKin()
    await Promise.all([flushPromise, purgePromise])
    assert.equal(purgeFinished, true)
    await assert.rejects(access(join(store.dir, `${createHash("sha256").update("purge-queue-session").digest("hex")}.json`)))
  } finally {
    // Release the gate first: if an assertion above threw, the flush would otherwise never
    // settle and leave a journal with pending chunks on disk. Their rejections are swallowed
    // so the original assertion failure is what surfaces.
    releaseKin?.()
    if (flushPromise) { await flushPromise.catch(() => {}) }
    if (purgePromise) { await purgePromise.catch(() => {}) }
  }
})

test("a chunk in backoff no longer blocks capture of newer messages", async () => {
  // Regression this catches: index.js:236 aborting the whole pass on one chunk with a
  // future nextAttemptAt, so live capture stops behind a single backed-off chunk. Red if
  // the newer message is not journaled, or if kin is invoked for the backed-off chunk.
  const store = createJournalStore(sharedStateHome, "/repo-backoff-skip")
  const now = Date.now()
  const old = userMessage("u-old", "chunk held in backoff")
  const oldText = serializeMessage(old)
  await seedJournal(store, "backoff-skip-session", [{
    key: messageKey(old, oldText), id: "u-old", source: oldText, topic: "backoff skip",
    chunks: [{
      body: oldText, state: "pending", attempts: 4, nextAttemptAt: now + 3_600_000,
    }],
  }])

  const calls = []
  const result = await flushJournal({
    store, sessionID: "backoff-skip-session",
    messages: [old, userMessage("u-new", "newer message behind a backed-off chunk")],
    options, includeRecent: false,
    runKin: async (input) => { calls.push(input); return { status: "success", staged: 1 } },
    now,
  })
  const journal = await store.read("backoff-skip-session")

  assert.ok(journal.messages.some((item) => item.id === "u-new"))
  assert.equal(result.attempted, 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].includes("newer message behind a backed-off chunk"), true)
})

test("live capture still runs past minCaptureChars and stays closed across a restart", async () => {
  // Regression this catches: a throttle that silently stops real capture. Red if a normal
  // session that produces new content past minCaptureChars and then idles captures zero
  // chunks, both on the first pass and after a simulated restart (fresh store instance).
  //
  // This is the criterion 7 guard, so it must be green against the CURRENT plugin: its job
  // is to detect a future throttle, not the known abort-the-pass defect at index.js:236.
  // No backed-off chunk is seeded here on purpose — with index.js:236 still aborting the
  // pass, ANY pending chunk ordered before the appended live item prevents today's code
  // from reaching it, which would make this guard red for criterion 6's defect instead of
  // for a throttle. Criterion 6 has its own deliberately-red guard: "a chunk in backoff no
  // longer blocks capture of newer messages".
  const projectDirectory = join(root, "live-capture-proj")
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-live-capture-state-"))
  const store = createJournalStore(stateRoot, projectDirectory)
  const now = Date.now()
  const old = userMessage("u-old", "old chunk held in backoff")
  const oldText = serializeMessage(old)
  const live = "live capture payload ".repeat(500)
  const liveText = serializeMessage(userMessage("u-live", live))
  // Only an already-captured message is seeded: terminal, so the flush loop skips it and
  // nothing is left in backoff to abort the pass before the new live item is reached.
  await seedJournal(store, "live-capture-session", [
    {
      key: messageKey(old, oldText), id: "u-old", source: oldText, topic: "live capture",
      chunks: [{ body: oldText, state: "staged", attempts: 1, nextAttemptAt: 0 }],
    },
  ])

  const spawned = spawnRecorder()
  const ctx = {
    options: { ...options, prime: false, dropRecentTurns: 0, chunkTimeoutMs: 5000, compactChunkTimeoutMs: 1000, stateRoot },
    location: { directory: projectDirectory, workspaceID: "ws-live", project: { directory: projectDirectory } },
    session: { async context() { return [old, userMessage("u-live", live)] }, async hook() {} },
    event: { subscribe: (opts) => feedWith("live-capture-session", projectDirectory, "ws-live") },
  }
  const idleGateClosed = needsFlush([old, userMessage("u-live", live)], await store.read("live-capture-session"),
    { minCaptureChars: 6000 })
  assert.equal(idleGateClosed, true, "the idle gate never opens for content past minCaptureChars")
  try {
    const cleanup = await (await import(compactionUrl("live-capture-minchars"))).default.setup(ctx)
    const capturedLive = await waitFor(async () => compactHookCalls(spawned) > 0)
    assert.equal(capturedLive, true, "live content past minCaptureChars was not captured")
    const journal = await store.read("live-capture-session")
    assert.ok(journal.messages.some((item) => item.id === "u-live"))

    // This test performs real capture, so its flush has to settle before cleanup.
    await waitForDrain(store, "live-capture-session", "the live-capture flush")
    await cleanup()
  } finally {
    delete globalThis.Bun
  }
})

test("a journal with abandoned chunks still captures new content past minCaptureChars", async () => {
  // Regression this catches: abandonment implemented as a journal-level sticky flag. Red if
  // one stale chunk silences a live session forever — a journal whose backlog was once too
  // old or too large then captures zero chunks, so real new content past minCaptureChars
  // never reaches kin. This is the amended criterion 3's central guarantee: abandonment is
  // per chunk, so the post-abandonment steady state must not gate capture.
  const projectDirectory = join(root, "abandoned-live-proj")
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-abandoned-live-state-"))
  const store = createJournalStore(stateRoot, projectDirectory)
  const old = userMessage("u-old", "eight day old backlog chunk")
  const oldText = serializeMessage(old)
  const live = "live capture payload after abandonment ".repeat(400)
  // The post-abandonment steady state: the existing chunk is already terminal "abandoned",
  // so nothing here is eligible for retry and only the new live content can drive kin.
  await seedJournal(store, "abandoned-live-session", [{
    key: messageKey(old, oldText), id: "u-old", source: oldText, topic: "abandoned live",
    chunks: [{ body: oldText, state: "abandoned", attempts: 5, nextAttemptAt: 0 }],
  }])

  const spawned = spawnRecorder()
  const ctx = {
    options: { ...options, prime: false, dropRecentTurns: 0, minCaptureChars: 6000,
      chunkTimeoutMs: 5000, compactChunkTimeoutMs: 1000, stateRoot },
    location: { directory: projectDirectory, workspaceID: "ws-abandoned-live",
      project: { directory: projectDirectory } },
    session: { async context() { return [old, userMessage("u-live", live)] }, async hook() {} },
    event: { subscribe: (opts) => feedWith("abandoned-live-session", projectDirectory, "ws-abandoned-live") },
  }
  try {
    const cleanup = await (await import(compactionUrl("abandoned-live-capture"))).default.setup(ctx)
    const capturedLive = await waitFor(async () => compactHookCalls(spawned) > 0)
    assert.equal(capturedLive, true,
      "a journal holding an abandoned chunk captured nothing for new content past minCaptureChars")
    const journal = await store.read("abandoned-live-session")
    assert.ok(journal.messages.some((item) => item.id === "u-live"),
      "the new live message was never journaled because the journal was treated as abandoned")
    assert.equal(journal.messages.find((item) => item.id === "u-old").chunks[0].state, "abandoned",
      "the abandoned chunk was resurrected for retry instead of staying terminal")

    // Capture ran here too, so this flush also has to settle before cleanup.
    await waitForDrain(store, "abandoned-live-session", "the post-abandonment capture flush")
    await cleanup()
  } finally {
    delete globalThis.Bun
  }
})

test("an aged inflight chunk reset on load becomes staged", async () => {
  // Criterion 6. Regression this catches: resetAgedInflight still writing the old "unknown"
  // name for a chunk orphaned by a crash, so the journal keeps a state the new terminal set
  // does not recognise. Red if the aged inflight chunk lands in any state other than
  // "staged".
  const store = createJournalStore(sharedStateHome, "/repo-inflight-staged")
  const now = Date.now()
  await seedJournal(store, "inflight-staged-session", [{
    key: "inflight-staged-1", id: "u-crash", source: "chunk orphaned inflight", topic: "inflight staged",
    chunks: [{
      body: "chunk orphaned inflight", state: "inflight", attempts: 1, nextAttemptAt: 0,
      lastAttemptAt: now - 10 * 60_000,
    }],
  }])

  await flushStoredJournal({
    store, sessionID: "inflight-staged-session",
    options: { ...options, compactChunkTimeoutMs: 90_000 },
    runKin: async () => ({ status: "success", staged: 1 }), now,
  })
  const chunk = (await store.read("inflight-staged-session")).messages[0].chunks[0]

  assert.equal(chunk.state, "staged",
    "an aged inflight chunk was not reset to the staged state on load")
})

test("the debug note for a kin attempt reports the new state names", async () => {
  // Criterion 7. Regression this catches: the debug note line still printing the old
  // success-state names, so operators reading the log see a state the journal never
  // contains. Red if the kin-attempt note omits state staged / state unparseable for the
  // two success shapes.
  const projectDirectory = join(root, "debug-note-proj")
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-debug-note-state-"))
  const store = createJournalStore(stateRoot, projectDirectory)
  const firstText = "session\n\npayload staged for the debug note"
  await seedJournal(store, "debug-note-staged", [{
    key: messageKey({ id: "u1" }, firstText), id: "u1", source: firstText, topic: "session",
    chunks: [{ body: firstText, state: "pending", attempts: 0, nextAttemptAt: 0 }],
  }])

  const spawned = []
  let stdoutForNext = "# Kindex: staged 2"
  globalThis.Bun = {
    spawn(args, spawnOptions) {
      spawned.push({ args, input: new TextDecoder().decode(spawnOptions.stdin) })
      const stdout = stdoutForNext
      stdoutForNext = "hook output without the staged line"
      return {
        stdout: readableStream(stdout), stderr: readableStream(""),
        exited: Promise.resolve(0), kill() {},
      }
    },
  }
  // The gate opens on the seeded due pending chunk alone (needsFlush retry branch), so
  // minCaptureChars is irrelevant here; context returns [] so no new content is journaled.
  const ctx = {
    options: { ...options, prime: false, debug: true, chunkTimeoutMs: 5000, compactChunkTimeoutMs: 1000, stateRoot },
    location: { directory: projectDirectory, workspaceID: "ws-debug-note", project: { directory: projectDirectory } },
    session: { async context() { return [] }, async hook() {} },
    event: { subscribe: (opts) => feedWith("debug-note-staged", projectDirectory, "ws-debug-note") },
  }
  const logged = []
  const oldError = console.error
  console.error = (...args) => logged.push(args.join(" "))
  try {
    const cleanup = await (await import(compactionUrl("debug-note-state-names"))).default.setup(ctx)
    const stagedNoted = await waitFor(async () => logged.some((line) => line.includes("state staged")))
    assert.equal(stagedNoted, true,
      `the kin-attempt note never reported "state staged" (logged=${logged.join(" | ")})`)
    const settled = await waitFor(async () => {
      const journal = await store.read("debug-note-staged")
      return journal.messages.some((item) => item.chunks.every((chunk) =>
        chunk.state !== "pending" && chunk.state !== "inflight"))
    })
    assert.equal(settled, true, "the staged-note session's chunk never settled")
    assert.equal(compactHookCalls(spawned), 1)
    await cleanup()

    // Second plugin instance: success with stdout lacking the staged line. A distinct
    // project directory, so the once-per-process startup sweep does not replay the first
    // session's already-terminal journal and add a spurious kin attempt. The idle gate
    // opens because the seeded chunk is pending and due.
    const secondDirectory = join(root, "debug-note-proj-second")
    const secondStore = createJournalStore(stateRoot, secondDirectory)
    const secondText = "session\n\npayload unparseable for the debug note"
    await seedJournal(secondStore, "debug-note-unparseable", [{
      key: messageKey({ id: "u1" }, secondText), id: "u1", source: secondText, topic: "session",
      chunks: [{ body: secondText, state: "pending", attempts: 0, nextAttemptAt: 0 }],
    }])
    const secondCleanup = await (await import(compactionUrl("debug-note-state-names"))).default.setup({
      ...ctx,
      location: { directory: secondDirectory, workspaceID: "ws-debug-note", project: { directory: secondDirectory } },
      event: { subscribe: (opts) => feedWith("debug-note-unparseable", secondDirectory, "ws-debug-note") },
    })
    const unparseableNoted = await waitFor(async () => logged.some((line) => line.includes("state unparseable")))
    assert.equal(unparseableNoted, true,
      `the kin-attempt note never reported "state unparseable" (logged=${logged.join(" | ")})`)
    const secondSettled = await waitFor(async () => {
      const journal = await secondStore.read("debug-note-unparseable")
      return journal.messages.some((item) => item.chunks.every((chunk) =>
        chunk.state !== "pending" && chunk.state !== "inflight"))
    })
    assert.equal(secondSettled, true, "the unparseable-note session's chunk never settled")
    assert.equal(compactHookCalls(spawned), 2, "the second session did not run kin exactly once")
    await secondCleanup()
  } finally {
    console.error = oldError
    delete globalThis.Bun
  }
})

const feedWith = (sessionID, directory, workspaceID) => {
  const feed = eventFeed()
  feed.push({ type: "session.execution.succeeded", data: { sessionID }, location: { directory, workspaceID } })
  return feed.subscribe({ signal: new AbortController().signal })
}

test("a journal drop emits one unconditional log naming the journal and count", async () => {
  // Regression this catches: journal deletion happening silently, so a lost backlog is
  // invisible. Red if store.remove deletes a journal with pending chunks without a
  // console.warn line naming the journal and the dropped count with debug off.
  const store = createJournalStore(sharedStateHome, "/repo-drop-log")
  await seedJournal(store, "drop-log-session", Array.from({ length: 5 }, (_, index) => ({
    key: `drop-${index}`, id: `u${index}`, source: `dropped body ${index}`, topic: "drop log",
    chunks: [{ body: `dropped body ${index}`, state: "pending", attempts: 1, nextAttemptAt: 0 }],
  })))

  const logged = []
  const oldWarn = console.warn
  console.warn = (...args) => logged.push(args.join(" "))
  try {
    assert.ok(purgeJournal, "purgeJournal must be exported — criterion 8 (journal drop must be logged)")
    await purgeJournal({ store, sessionID: "drop-log-session", options: { ...options, compactChunkTimeoutMs: 90_000 } })
  } finally {
    console.warn = oldWarn
  }
  const dropped = await waitForLog(logged, /drop-log-session/,
    "the journal drop")
  assert.ok(dropped.some((line) => /\b5\b/.test(line)),
    "the journal drop emitted no unconditional log naming the journal and count 5")
})

test("per-event caps and kin passthrough survive the throttle", async () => {
  // Regression this catches: the throttle changing what kin is invoked with or how many
  // chunks one event may attempt. Red if the idle path exceeds maxChunks, or if kinBin,
  // the per-path timeout, or the configured env no longer reach the spawn.
  const projectDirectory = join(root, "caps-proj")
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-caps-passthrough-state-"))
  const store = createJournalStore(stateRoot, projectDirectory)
  const spawned = spawnRecorder()
  const ctx = {
    options: {
      ...options, prime: false, minCaptureChars: 0, dropRecentTurns: 0,
      kinBin: "kin-throttled", env: { KINDEX_TEST_ENV: "passthrough" },
      chunkTimeoutMs: 5000, compactChunkTimeoutMs: 1000,
      stateRoot,
    },
    location: { directory: projectDirectory, workspaceID: "ws-caps", project: { directory: projectDirectory } },
    session: {
      async context() {
        return Array.from({ length: 12 }, (_, index) => userMessage(`u${index}`, `capped capture ${index}`))
      },
      async hook() {},
    },
    event: { subscribe: (opts) => feedWith("caps-session", projectDirectory, "ws-caps") },
  }
  try {
    const cleanup = await (await import(compactionUrl("caps-kin-passthrough"))).default.setup(ctx)
    const capped = await waitFor(async () => compactHookCalls(spawned) >= options.maxChunks)
    assert.equal(capped, true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    const hooks = spawned.filter(({ args }) => args.includes("compact-hook"))
    assert.equal(hooks.length, options.maxChunks)
    assert.ok(hooks.every(({ args, cwd, input }) => args[0] === "kin-throttled" && cwd === projectDirectory &&
      typeof input === "string" && input.length > 0))
    assert.ok(hooks.every(({ args }) => args[1] === "compact-hook"))
    await cleanup()
  } finally {
    delete globalThis.Bun
  }
})

test("kin invocations stay strictly one at a time under the throttle", async () => {
  // Regression this catches: the retry/skip pass spawning chunks concurrently, multiplying
  // the 20-26s LLM load instead of bounding it. Red if two compact-hook children are ever
  // alive at the same time.
  const store = createJournalStore(sharedStateHome, "/repo-serial")
  let active = 0
  let maxActive = 0
  const spawnCounts = []
  globalThis.Bun = {
    spawn(args) {
      if (args.includes("compact-hook")) {
        active++
        spawnCounts.push(active)
        maxActive = Math.max(maxActive, active)
      }
      return {
        stdout: readableStream("staged"), stderr: readableStream(""),
        exited: new Promise((resolve) => setTimeout(() => { active--; resolve(0) }, 2)),
        kill() {},
      }
    },
  }
  const gatedKin = async () => {
    const child = globalThis.Bun.spawn(["kin", "compact-hook"])
    await child.exited
    return { status: "success", staged: 1 }
  }
  try {
    await seedJournal(store, "serial-session", Array.from({ length: 4 }, (_, index) => ({
      key: `serial-${index}`, id: `u${index}`, source: `serial backlog ${index}`, topic: "serial",
      chunks: [{ body: `serial backlog ${index}`, state: "pending", attempts: 0, nextAttemptAt: 0 }],
    })))
    const backlog = await flushStoredJournal({
      store, sessionID: "serial-session",
      options: { ...options, compactChunkTimeoutMs: 90_000 }, runKin: gatedKin,
    })
    assert.equal(backlog.attempted, 4)

    const live = await flushJournal({
      store, sessionID: "serial-live-session", messages: [userMessage("u1", "serial live payload")],
      options, includeRecent: false, runKin: gatedKin,
    })
    assert.equal(live.attempted, 1)
    assert.equal(maxActive, 1)
    assert.deepEqual(spawnCounts, [1, 1, 1, 1, 1])
  } finally {
    delete globalThis.Bun
  }
})

test("the chunk kill timer bounds a kin call that never returns", async () => {
  // Regression this catches: the throttle dropping or widening the kill timer, so one hung
  // 20-26s LLM call blocks the whole queue forever. Red if a compact-hook child that never
  // exits is not killed at compactChunkTimeoutMs, or if the timed-out chunk is left inflight
  // instead of returned to pending with backoff. Asserts CURRENT behavior, not new behavior.
  //
  // The kill timer lives inside the plugin's private child-process runner, so it is driven
  // through the plugin's own idle capture path, which calls that runner with the per-path
  // timeout. The fake child never resolves `exited`, so only the timer can end the pass.
  const projectDirectory = join(root, "kill-timer-proj")
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-kill-timer-state-"))
  const store = createJournalStore(stateRoot, projectDirectory)
  const message = userMessage("u1", "payload behind a hung kin")
  const text = serializeMessage(message)

  let killed = 0
  let spawnCount = 0
  globalThis.Bun = {
    spawn(args) {
      spawnCount++
      // The child never exits on its own; kill() is what ends it, exactly as a real SIGKILL
      // closes the pipes and resolves `exited`. Without this the plugin's Promise.all over
      // stdout/stderr/exited never settles and the test hangs instead of proving the timer.
      let settle
      const exited = new Promise((resolve) => { settle = resolve })
      const closed = () => new ReadableStream({ start(c) { c.close() } })
      return {
        stdout: closed(),
        stderr: closed(),
        exited,
        kill() { killed++; settle(137) },
      }
    },
  }
  const ctx = {
    options: {
      ...options, prime: false, minCaptureChars: 0, dropRecentTurns: 0,
      // The idle capture path takes chunkTimeoutMs (index.js:228-230, includeRecent false);
      // compactChunkTimeoutMs only governs the compaction and stale-sweep paths.
      chunkTimeoutMs: 40, compactChunkTimeoutMs: 40,
      stateRoot,
    },
    location: { directory: projectDirectory, workspaceID: "ws-kill", project: { directory: projectDirectory } },
    session: { async context() { return [message] }, async hook() {} },
    event: { subscribe: (opts) => feedWith("kill-timer-session", projectDirectory, "ws-kill") },
  }
  const startedAt = Date.now()
  try {
    const cleanup = await (await import(compactionUrl("chunk-kill-timer"))).default.setup(ctx)
    const timedOut = await waitFor(async () => {
      const journal = await store.read("kill-timer-session")
      return journal.messages.some((item) => item.id === "u1" &&
        // The attempt is written as inflight before the child runs; only the kill timer can
        // end it, after which the chunk returns to pending with a backoff delay. A chunk left
        // inflight forever means the timer is gone.
        item.chunks.some((chunk) => chunk.attempts >= 1 && chunk.state === "pending" &&
          chunk.nextAttemptAt > Date.now()))
    })
    const elapsed = Date.now() - startedAt

    assert.equal(timedOut, true, "the timed-out chunk was not returned to pending with a backoff delay")
    assert.ok(spawnCount > 0, "no compact-hook child was spawned")
    assert.ok(killed > 0, "the hung compact-hook child was never killed by the kill timer")
    assert.ok(elapsed < 5000, `the hung kin call was not cut off by the kill timer (${elapsed}ms)`)
    const chunk = (await store.read("kill-timer-session")).messages
      .find((item) => item.id === "u1").chunks[0]
    assert.equal(chunk.state, "pending")
    assert.ok(chunk.nextAttemptAt > Date.now(), "the timed-out chunk has no backoff delay")
    await cleanup()
  } finally {
    delete globalThis.Bun
  }
})

test("never runs two kin children at once across plugin instances", async () => {
  // What this polices is the MODULE-SCOPE kinChain (index.js:84, withGlobalKinLock at
  // index.js:114). Red if withGlobalKinLock stops chaining tasks on kinChain — then both
  // instances reach the gated spawn at once and peak becomes 2.
  //
  // Two traps here can each make peak === 1 hold while kinChain is dead, so both are
  // closed and both have a premise assertion below:
  //   1. A SHARED HOOK REGISTRY. One Map for both setups means instance B's setup()
  //      overwrites instance A's "compaction" entry, so both hook invocations drive B.
  //      The symptom is one instance handling two session ids — every spawn carries B's
  //      payload — while the test believes it proved cross-instance serialisation. Hence
  //      one registry per instance.
  //   2. A SHARED STATE ROOT. The capture path also takes a cross-process file lock at
  //      index.js:612 (withKinFileLock on the .kin-lock directory derived from stateRoot
  //      at index.js:584). One stateRoot for both instances means that lock alone holds
  //      the peak to 1, so the test stays green with kinChain neutered. Hence one state
  //      root per instance, which also keeps this test independent of the file-lock test
  //      below, whose whole subject is a shared .kin-lock.
  // With both closed, the only thing left that can serialise these two instances is the
  // module-scope kinChain, shared because both setups come from the same module in the
  // same process (the separate-module-instance case is the file-lock test that follows,
  // which imports the plugin twice).
  //
  // The peak alone is not proof: a plugin that spawned nothing would also report
  // peak === 1. So after the gates drain this asserts BOTH sessions' payloads reached
  // the spawn recorder, i.e. two kin calls happened and never overlapped.
  // One state root per instance: a shared one lets the cross-process .kin-lock at
  // index.js:612 serialise the two instances on its own, leaving kinChain unexercised.
  const [lockStateA, lockStateB] = await Promise.all([
    mkdtemp(join(tempRoot, "kindex-lockchain-a-state-")),
    mkdtemp(join(tempRoot, "kindex-lockchain-b-state-")),
  ])
  compactionPlugin.resetKinLockForTests()
  // A bespoke fake, not spawnRecorder: its exited is Promise.resolve(code), so the child
  // settles immediately and the peak is always 1. Measuring a peak needs the child held
  // open until the gate below releases.
  const spawned = []
  let active = 0
  let peak = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  globalThis.Bun = {
    spawn(args, spawnOptions) {
      if (!args.includes("compact-hook")) {
        return { stdout: { text: async () => "" }, stderr: { text: async () => "" }, exited: Promise.resolve(0), kill() {} }
      }
      spawned.push(spawnOptions?.stdin instanceof Uint8Array
        ? new TextDecoder().decode(spawnOptions.stdin) : null)
      active++
      peak = Math.max(peak, active)
      return {
        stdout: { text: async () => "# Kindex: staged 1" },
        stderr: { text: async () => "" },
        exited: gate.then(() => { active--; return 0 }),
        kill() {},
      }
    },
  }
  // Distinct per-instance payloads: the shared "topic" first line is the only common
  // substring, so a payload match proves which session's capture ran.
  const messagesFor = (marker) => [
    userMessage("u1", "topic"),
    userMessage("u2", `${marker}-`.repeat(1800)),
  ]
  // One hook registry per instance: a shared Map lets the second setup() overwrite the
  // first's "compaction" entry, collapsing the test back to a single instance.
  const instance = (directory, hooks, messages, stateRoot) => ({
    options: { ...options, chunkChars: 3400, maxFlushChunks: 8, prime: false, minCaptureChars: 0, dropRecentTurns: 0, chunkTimeoutMs: 5000, captureOnCompact: true, stateRoot },
    location: { directory, workspaceID: "ws-lock", project: { directory } },
    session: {
      async context() { return messages },
      async hook(name, callback) { hooks.set(name, callback) },
    },
    event: { subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }) },
  })
  const dirs = await Promise.all([
    mkdtemp(join(tempRoot, "kindex-lock-a-")),
    mkdtemp(join(tempRoot, "kindex-lock-b-")),
  ])
  const messagesA = messagesFor("lock-payload-a")
  const messagesB = messagesFor("lock-payload-b")
  const hooksA = new Map()
  const hooksB = new Map()
  let a, b
  try {
    a = await compactionPlugin.default.setup(instance(dirs[0], hooksA, messagesA, lockStateA))
    b = await compactionPlugin.default.setup(instance(dirs[1], hooksB, messagesB, lockStateB))
    // Both setups must have registered their own hook; if the registries collapsed the
    // two instances would share one closure and the peak assertion would be vacuous.
    // This is the strongest premise available here: both setups use the same module
    // instance on purpose (the module-scope kinChain is what is under test), so
    // module.default identity cannot distinguish them.
    assert.notEqual(hooksA.get("compaction"), hooksB.get("compaction"),
      "test premise: each plugin instance registered its own compaction hook")
    // And the two must not share a lock directory, or the file lock at index.js:612 can
    // hold peak to 1 by itself and kinChain goes unexercised.
    assert.notEqual(lockStateA, lockStateB,
      "test premise: each plugin instance has its own state root, so no .kin-lock directory is shared")
    const first = hooksA.get("compaction")({ sessionID: "lock-session-a", system: [], messages: [] })
    const second = hooksB.get("compaction")({ sessionID: "lock-session-b", system: [], messages: [] })
    await waitFor(() => active > 0)
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(peak, 1, `criterion: two plugin instances must not overlap kin children (peak=${peak})`)
    release()
    await Promise.all([first, second])
    assert.equal(peak, 1, `criterion: kin children stay serialised for the whole capture (peak=${peak})`)
    // The premise of the peak assertion: peak === 1 is only meaningful if two captures
    // actually happened. The spawn count is chunk-driven (chunkChars 3400 over ~27k-char
    // payloads yields ~8 chunks per session), so the proof is that BOTH sessions' payloads
    // reached kin, not that the count equals two.
    assert.ok(spawned.length >= 2,
      `criterion: both sessions must reach kin (expected >= 2 compact-hook spawns, got ${spawned.length})`)
    assert.ok(spawned.some((input) => typeof input === "string" && input.includes("lock-payload-a")),
      `session A's capture (lock-payload-a) never reached the kin spawn, so peak=1 proves nothing (${spawned.length} spawns)`)
    assert.ok(spawned.some((input) => typeof input === "string" && input.includes("lock-payload-b")),
      `session B's capture (lock-payload-b) never reached the kin spawn, so peak=1 proves nothing (${spawned.length} spawns)`)
    await a()
    await b()
  } finally {
    // The gate must be released even if the peak assertion throws, or the gated kin child
    // stays pending on the module-scope kinChain for the rest of the run.
    release()
    await a?.()
    await b?.()
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

test("file lock serialises kin across separate module instances", async () => {
  // OpenCode loads the plugin once per location, so each location gets its own module
  // instance with its own kinChain. Only the shared lock directory can serialise them.
  //
  // The state root is shared by both instances on purpose — that is what makes the
  // on-disk .kin-lock the only serialising agent here. The kinChain test above uses its
  // own private state roots so the two cannot satisfy each other's premise.
  //
  // Red if withKinFileLock stops guarding the kin child (peak becomes 2), or if either
  // session's capture never reaches kin, which would leave peak=1 vacuously true.
  const stateHome = await mkdtemp(join(tempRoot, "kindex-flock-state-"))
  const [first, second] = await Promise.all([
    import("../plugins/kindex-compaction/index.js?instance=a"),
    import("../plugins/kindex-compaction/index.js?instance=b"),
  ])
  assert.notEqual(first.default, second.default, "test premise: two distinct module instances")

  // A bespoke fake, not spawnRecorder: its exited is Promise.resolve(code), so the child
  // settles immediately and the peak is always 1. Measuring a peak needs each child held
  // open until its own gate releases.
  const spawned = []
  let active = 0
  let peak = 0
  const gates = []
  globalThis.Bun = {
    spawn(args, spawnOptions) {
      if (!args.includes("compact-hook")) {
        return { stdout: { text: async () => "" }, stderr: { text: async () => "" }, exited: Promise.resolve(0), kill() {} }
      }
      spawned.push(spawnOptions?.stdin instanceof Uint8Array
        ? new TextDecoder().decode(spawnOptions.stdin) : null)
      active++
      peak = Math.max(peak, active)
      return {
        stdout: { text: async () => "# Kindex: staged 1" },
        stderr: { text: async () => "" },
        exited: new Promise((resolve) => gates.push(() => { active--; resolve(0) })),
        kill() {},
      }
    },
  }

  // Distinct per-instance payloads: the shared "topic" first line is the only common
  // substring, so a payload match proves which module instance's capture ran.
  const messagesFor = (marker) => [
    userMessage("u1", "topic"),
    userMessage("u2", `${marker}-`.repeat(1800)),
  ]
  const instance = (directory, sink, messages) => ({
    options: { ...options, chunkChars: 3400, maxFlushChunks: 8, prime: false, minCaptureChars: 0, dropRecentTurns: 0, chunkTimeoutMs: 5000, captureOnCompact: true, stateRoot: stateHome },
    location: { directory, workspaceID: "ws-flock", project: { directory } },
    session: {
      async context() { return messages },
      async hook(name, callback) { sink.set(name, callback) },
    },
    event: { subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }) },
  })

  let cleanups = []
  try {
    const dirs = await Promise.all([
      mkdtemp(join(tempRoot, "kindex-flock-a-")),
      mkdtemp(join(tempRoot, "kindex-flock-b-")),
    ])
    const sinks = [new Map(), new Map()]
    const messagesList = [messagesFor("flock-payload-a"), messagesFor("flock-payload-b")]
    const pairs = [[first, dirs[0], sinks[0], messagesList[0]], [second, dirs[1], sinks[1], messagesList[1]]]
    for (const [mod, dir, sink, messages] of pairs) {
      cleanups.push(await mod.default.setup(instance(dir, sink, messages)))
    }
    const firstRun = sinks[0].get("compaction")({ sessionID: "flock-session-a", system: [], messages: [] })
    await waitFor(() => active > 0)
    const secondRun = sinks[1].get("compaction")({ sessionID: "flock-session-b", system: [], messages: [] })
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(peak, 1, `criterion: separate module instances must not overlap kin children (peak=${peak})`)
    const drain = async () => {
      const settled = await waitFor(async () => gates.length > 0, 400, 25)
      if (settled) gates.shift()()
      return settled
    }
    while (await drain()) { /* release each serialised child as it starts */ }
    await Promise.all([firstRun, secondRun])
    assert.equal(peak, 1, `criterion: kin children stay serialised for the whole capture (peak=${peak})`)
    // The premise of the peak assertion: peak === 1 is only meaningful if two captures
    // actually happened, from two separate module instances. The spawn count is
    // chunk-driven (chunkChars 3400 over ~27k-char payloads yields ~8 chunks per
    // instance), so the proof is that BOTH instances' payloads reached kin, not that the
    // count equals two.
    assert.ok(spawned.length >= 2,
      `criterion: both module instances must reach kin (expected >= 2 compact-hook spawns, got ${spawned.length})`)
    assert.ok(spawned.some((input) => typeof input === "string" && input.includes("flock-payload-a")),
      `module instance A's capture (flock-payload-a) never reached the kin spawn, so peak=1 proves nothing (${spawned.length} spawns)`)
    assert.ok(spawned.some((input) => typeof input === "string" && input.includes("flock-payload-b")),
      `module instance B's capture (flock-payload-b) never reached the kin spawn, so peak=1 proves nothing (${spawned.length} spawns)`)
    await Promise.all(cleanups.map((cleanup) => cleanup?.()))
  } finally {
    // Release every gated child even if an assertion above throws; a pending exited
    // promise would otherwise stay on that module instance's kinChain forever.
    while (gates.length) gates.shift()()
    await Promise.all(cleanups.map((cleanup) => cleanup?.()))
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

test("captures never overlap even when an interactive call proceeds under lock contention", async () => {
  // contextBlock and prime run outside the per-session flush queue, so a second plugin
  // instance can start them while another instance is mid-capture.
  //
  // Decision (2026-12-15): the machine-wide .kin-lock is best-effort for INTERACTIVE
  // read-only kin calls. withBoundedKinLock runs the task UNLOCKED once
  // interactiveLockWaitMs expires, so a `kin context` memory injection or `kin prime`
  // MAY overlap a background capture. That is deliberate and stays. What is guaranteed,
  // and what this test asserts, is narrower: a CAPTURE never overlaps another capture.
  // kinAttempt returns { status: "skipped" } on LOCK_UNACQUIRED instead of running
  // unlocked, and the capture path does not use withBoundedKinLock, so a second
  // compact-hook child can never be spawned while the first holds the lock.
  const stateHome = await mkdtemp(join(tempRoot, "kindex-interactive-state-"))
  const [captureMod, contextMod] = await Promise.all([
    import("../plugins/kindex-compaction/index.js?instance=interactive-a"),
    import("../plugins/kindex-compaction/index.js?instance=interactive-b"),
  ])
  const active = { "compact-hook": 0, context: 0 }
  const peak = { "compact-hook": 0, context: 0 }
  const kinds = []
  const gates = []
  let cleanups = []
  globalThis.Bun = {
    spawn(args) {
      if (args[1] === "--version") {
        return { stdout: { text: async () => "kin 1.2.3" }, stderr: { text: async () => "" }, exited: Promise.resolve(0), kill() {} }
      }
      const kind = args[1]
      active[kind]++
      peak[kind] = Math.max(peak[kind], active[kind])
      kinds.push(kind)
      return {
        stdout: { text: async () => (args.includes("compact-hook") ? "# Kindex: staged 1" : "durable context") },
        stderr: { text: async () => "" },
        exited: new Promise((resolve) => gates.push(() => { active[kind]--; resolve(0) })),
        kill() {},
      }
    },
  }
  const messages = [userMessage("u1", "topic"), userMessage("u2", "source-".repeat(1800))]
  const instance = (directory, sink) => ({
    options: { ...options, chunkChars: 3400, maxFlushChunks: 8, prime: false, minCaptureChars: 0, dropRecentTurns: 0, chunkTimeoutMs: 5000, captureOnCompact: true, contextTokens: 400, interactiveLockWaitMs: 1500, stateRoot: stateHome },
    location: { directory, workspaceID: "ws-interactive", project: { directory } },
    session: { async context() { return messages }, async hook(name, callback) { sink.set(name, callback) } },
    event: { subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }) },
  })
  try {
    const dirs = await Promise.all([
      mkdtemp(join(tempRoot, "kindex-interactive-a-")),
      mkdtemp(join(tempRoot, "kindex-interactive-b-")),
    ])
    const sinks = [new Map(), new Map()]
    for (const [mod, dir, sink] of [[captureMod, dirs[0], sinks[0]], [contextMod, dirs[1], sinks[1]]]) {
      cleanups.push(await mod.default.setup(instance(dir, sink)))
    }
    const capture = sinks[0].get("compaction")({ sessionID: "interactive-a", system: [], messages: [] })
    await waitFor(() => kinds.includes("compact-hook"))
    const context = sinks[1].get("compaction")({ sessionID: "interactive-b", system: [], messages: [] })
    // Lock held by A's gated compact-hook child: B's capture attempt must skip, so the
    // only way a `context` spawn appears is the interactive path proceeding unlocked.
    await waitFor(async () => kinds.includes("context"), 400, 25)
    assert.ok(kinds.includes("context"),
      `criterion: the interactive context call proceeds under lock contention instead of stalling (kinds=${kinds.join(",")})`)
    assert.equal(peak["compact-hook"], 1,
      `criterion: a capture must never overlap another capture (peak=${JSON.stringify(peak)} kinds=${kinds.join(",")})`)
    assert.equal(kinds.filter((k) => k === "compact-hook").length, 1,
      `criterion: instance B skips its capture while the lock is held instead of spawning a second compact-hook (kinds=${kinds.join(",")})`)
    while (await waitFor(async () => gates.length > 0, 400, 25)) gates.shift()()
    await Promise.all([capture, context])
    assert.equal(peak["compact-hook"], 1,
      `criterion: captures stay serialised for the whole run (peak=${JSON.stringify(peak)} kinds=${kinds.join(",")})`)
    await Promise.all(cleanups.map((cleanup) => cleanup?.()))
  } finally {
    // A throw before the gates are drained would otherwise park a gated compact-hook
    // child on the module-scope kinChain, and its spawn would land in a later test's
    // recorder (this test's own capture-peak and compact-hook-count assertions included).
    while (gates.length > 0) gates.shift()()
    await Promise.all(cleanups.map((cleanup) => cleanup?.()))
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

test("memory plugin skips orientation while a capture holds the kin lock", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-orient-state-"))
  const hooks = new Map()
  const spawned = []
  globalThis.Bun = {
    spawn(args) {
      spawned.push(args.join(" "))
      const text = args[1] === "--version" ? "kin 1.2.3" : "orientation text"
      return { stdout: { text: async () => text }, exited: Promise.resolve(0), kill() {} }
    },
  }
  try {
    await memoryPlugin.setup({
      options: { stateRoot },
      location: { directory: root, workspaceID: "ws-orient", project: { directory: root } },
      session: { async hook(name, callback) { hooks.set(name, callback) } },
    })
    const lockDir = compactionPlugin.kinLockDirFor(stateRoot)
    await mkdir(lockDir, { recursive: true })
    const event = { sessionID: "orient-session", system: [], messages: [] }
    await hooks.get("compaction")(event)
    assert.equal(spawned.some((line) => line.includes("kin context")), false,
      `criterion: orientation must not start a second kin stream (spawned=${spawned.join(" | ")})`)
    assert.equal(messageTexts(event).some((text) => text.includes("Kindex orientation")), false)

    await rm(lockDir, { recursive: true, force: true })
    const released = { sessionID: "orient-session", system: [], messages: [] }
    await hooks.get("compaction")(released)
    assert.ok(spawned.some((line) => line.includes("kin context")),
      "criterion: orientation still runs when no capture holds the lock")
    assert.ok(messageTexts(released).some((text) => text.includes("Kindex orientation")))
    assert.equal(released.system.some((entry) => String(entry.text).includes("Kindex orientation")), false,
      "orientation in the system prompt would discard the prompt cache at compaction")
  } finally {
    delete globalThis.Bun
  }
})

// --- machine-wide idle cooldown (ACCEPTANCE.md) -------------------------------------
// Shared fixture builder for the cooldown tests. Each instance gets its own temp
// project directory and a shared temp stateRoot, small cooldown, and a per-instance
// spawn sink so one instance's kin calls never land in another instance's recorder.
const idleCooldownFixture = async ({
  moduleUrl,
  stateRoot, directory, workspaceID, sessionID, messages,
  idleCooldownMs, captureOnIdle = true, extraOptions = {}, contextFails = false,
}) => {
  const mod = await import(moduleUrl)
  const feed = eventFeed()
  const spawned = []
  const hooks = new Map()
  const ctx = {
    options: {
      ...options, prime: false, minCaptureChars: 0, dropRecentTurns: 0,
      chunkTimeoutMs: 5000, compactChunkTimeoutMs: 1000, captureOnIdle,
      stateRoot, idleCooldownMs, ...extraOptions,
    },
    location: { directory, workspaceID, project: { directory } },
    session: {
      async context({ sessionID: requested }) {
        if (requested !== sessionID) throw new Error(`unexpected context read for ${requested}`)
        // The gone-session seam: 2.4.5 raises SessionNotFoundError (HTTP 404) for a
        // deleted session rather than returning an empty list.
        if (contextFails) throw new Error("SessionNotFoundError: the requested session does not exist (HTTP 404)")
        return messages
      },
      async get() { throw new Error("session lookup must not run for located idle events") },
      async hook(name, callback) { hooks.set(name, callback) },
    },
    event: { subscribe: (opts) => feed.subscribe(opts) },
  }
  // Installs its own base fake Bun so a caller that never installed one still gets a
  // working spawn seam; a pre-installed fake (the usual spawnRecorder() pattern) is kept
  // and wrapped below so its recorder stays the source of truth.
  const previousBun = globalThis.Bun
  if (!previousBun) {
    globalThis.Bun = {
      spawn() {
        return {
          stdout: readableStream("staged"),
          stderr: readableStream(""),
          exited: Promise.resolve(0),
          kill() {},
        }
      },
    }
  }
  const realSpawn = globalThis.Bun.spawn
  globalThis.Bun = {
    spawn(args, spawnOptions) {
      // Filter by this fixture's directory: globalThis.Bun is process-global, so a
      // foreign instance's kin call must not pollute this instance's recorder.
      if (spawnOptions?.cwd === directory) {
        spawned.push({ args, cwd: spawnOptions.cwd, input: spawnOptions.stdin == null
          ? null : new TextDecoder().decode(spawnOptions.stdin) })
      }
      return realSpawn(args, spawnOptions)
    },
  }
  const cleanup = async () => {
    await innerCleanup?.()
    globalThis.Bun = previousBun
  }
  const innerCleanup = await mod.default.setup(ctx)
  return { mod, feed, spawned, hooks, ctx, cleanup }
}

const idleEvent = (sessionID, directory, workspaceID) => ({
  type: "session.execution.succeeded", data: { sessionID }, location: { directory, workspaceID },
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const heartbeatFile = (stateRoot) => join(stateRoot, "opencode", "kindex-compaction", ".last-idle")

const heartbeatExists = async (stateRoot) => {
  try {
    await stat(heartbeatFile(stateRoot))
    return true
  } catch {
    return false
  }
}

test("idle cooldown 0 captures immediately and never writes the heartbeat file", async () => {
  // Regression this catches: the cooldown path becoming unconditional, so the default
  // configuration defers every idle capture behind a timer. Red if idleCooldownMs 0
  // delays the compact-hook spawn, or if a .last-idle heartbeat file appears at all.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-idle-zero-state-"))
  const directory = join(root, "idle-zero-proj")
  const spawned = spawnRecorder()
  try {
    const fixture = await idleCooldownFixture({
      moduleUrl: compactionUrl("idle-zero"),
      stateRoot, directory, workspaceID: "ws-idle-zero", sessionID: "idle-zero-session",
      messages: [userMessage("u1", "idle cooldown zero capture")], idleCooldownMs: 0,
    })
    fixture.feed.push(idleEvent("idle-zero-session", directory, "ws-idle-zero"))
    const captured = await waitFor(async () => compactHookCalls(fixture.spawned) > 0)
    assert.equal(captured, true,
      "criterion: idleCooldownMs 0 must capture on session.execution.succeeded immediately, as it does today")
    assert.equal(await heartbeatExists(stateRoot), false,
      "criterion: idleCooldownMs 0 must not write the shared .last-idle heartbeat file")
    await fixture.cleanup()
  } finally {
    delete globalThis.Bun
  }
})

test("idle cooldown defers capture until the machine has been quiet for the cooldown", async () =>
  // Regression this catches: a cooldown that still captures on the idle event itself.
  // Red if any compact-hook spawn happens before idleCooldownMs has elapsed after the
  // idle event, or if no capture ever runs once the heartbeat has aged past the window.
  {
    const stateRoot = await mkdtemp(join(tempRoot, "kindex-idle-defer-state-"))
    const directory = join(root, "idle-defer-proj")
    const spawned = spawnRecorder()
    try {
      const fixture = await idleCooldownFixture({
        moduleUrl: compactionUrl("idle-defer"),
        stateRoot, directory, workspaceID: "ws-idle-defer", sessionID: "idle-defer-session",
        messages: [userMessage("u1", "idle cooldown deferred capture")], idleCooldownMs: 100,
      })
      const startedAt = Date.now()
      fixture.feed.push(idleEvent("idle-defer-session", directory, "ws-idle-defer"))
      await sleep(40)
      assert.equal(compactHookCalls(fixture.spawned), 0,
        "criterion: an idle event with cooldown > 0 must not capture before the cooldown elapses")
      assert.equal(await heartbeatExists(stateRoot), true,
        "criterion: the idle event must write the shared .last-idle heartbeat file")
      const captured = await waitFor(async () => compactHookCalls(fixture.spawned) > 0)
      assert.equal(captured, true,
        "criterion: the cooldown fire must capture once the machine is quiet for the cooldown")
      assert.ok(Date.now() - startedAt >= 100,
        "criterion: the capture must not run earlier than idleCooldownMs after the idle event")
      await fixture.cleanup()
    } finally {
      delete globalThis.Bun
    }
  })

test("idle events closer together than the cooldown keep deferring the capture", async () => {
  // Regression this catches: a timer that is started once and never reset, so the
  // debounce collapses to a fixed delay. Red if capture fires while idle events are
  // still arriving closer together than idleCooldownMs, or never fires after the gap.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-idle-debounce-state-"))
  const directory = join(root, "idle-debounce-proj")
  const spawned = spawnRecorder()
  // Cooldown and event spacing, named so the margin below the deadline is explicit.
  const COOLDOWN_MS = 100
  const GAP_MS = 50
  try {
    const fixture = await idleCooldownFixture({
      moduleUrl: compactionUrl("idle-debounce"),
      stateRoot, directory, workspaceID: "ws-idle-debounce", sessionID: "idle-debounce-session",
      messages: [userMessage("u1", "idle debounce capture")], idleCooldownMs: COOLDOWN_MS,
    })
    for (let round = 0; round < 3; round++) {
      fixture.feed.push(idleEvent("idle-debounce-session", directory, "ws-idle-debounce"))
      // Checked GAP_MS after the event, i.e. COOLDOWN_MS - GAP_MS = 50ms = one full gap
      // BEFORE the cooldown deadline. The previous check sat at exactly GAP_MS = the
      // deadline, so a timer firing on time made a correct plugin look broken on a loaded
      // Linux runner. A negative assertion needs margin EARLIER than the deadline, not later.
      await sleep(GAP_MS)
      assert.equal(compactHookCalls(fixture.spawned), 0,
        `criterion: idle events ${GAP_MS}ms apart must keep deferring the capture (round ${round}, checked ${GAP_MS}ms after the event, ${COOLDOWN_MS - GAP_MS}ms before the ${COOLDOWN_MS}ms cooldown deadline)`)
    }
    const captured = await waitFor(async () => compactHookCalls(fixture.spawned) > 0)
    assert.equal(captured, true,
      "criterion: capture must fire once idle events stop and a full cooldown passes")
    await fixture.cleanup()
  } finally {
    delete globalThis.Bun
  }
})

test("another instance's idle heartbeat defers this instance's cooldown fire", async () => {
  // Regression this catches: a per-instance in-memory cooldown that ignores the shared
  // heartbeat file. Red if instance A captures while instance B's idle heartbeat is
  // still younger than the cooldown, i.e. the two instances do not share one timer.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-idle-shared-state-"))
  const dirA = join(root, "idle-shared-a")
  const dirB = join(root, "idle-shared-b")
  const messages = [userMessage("u1", "shared heartbeat capture")]
  const spawned = spawnRecorder()
  try {
    const a = await idleCooldownFixture({
      moduleUrl: compactionUrl("idle-shared-a"),
      stateRoot, directory: dirA, workspaceID: "ws-idle-shared", sessionID: "idle-shared-a",
      messages, idleCooldownMs: 100,
    })
    const b = await idleCooldownFixture({
      moduleUrl: compactionUrl("idle-shared-b"),
      stateRoot, directory: dirB, workspaceID: "ws-idle-shared", sessionID: "idle-shared-b",
      messages, idleCooldownMs: 100,
    })
    a.feed.push(idleEvent("idle-shared-a", dirA, "ws-idle-shared"))
    await sleep(50)
    b.feed.push(idleEvent("idle-shared-b", dirB, "ws-idle-shared"))
    await sleep(80)
    assert.equal(compactHookCalls(a.spawned), 0,
      "criterion: instance B's idle heartbeat must defer instance A's cooldown fire")
    const captured = await waitFor(async () => compactHookCalls(a.spawned) > 0)
    assert.equal(captured, true,
      "criterion: instance A must capture once the shared heartbeat ages past the cooldown")
    await Promise.all([a.cleanup(), b.cleanup()])
  } finally {
    delete globalThis.Bun
  }
})

test("an idle event from another location is ignored and does not hold the heartbeat", async () => {
  // Regression this catches: the heartbeat written, or the pending set filled, before the
  // location filter, so another location's idle either captures here or holds this
  // location's cooldown open forever. Red if a foreign-directory idle event captures for
  // this location, writes the heartbeat, or stops this location's own idle from firing.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-idle-foreign-state-"))
  const directory = join(root, "idle-foreign-proj")
  const spawned = spawnRecorder()
  try {
    const fixture = await idleCooldownFixture({
      moduleUrl: compactionUrl("idle-foreign"),
      stateRoot, directory, workspaceID: "ws-idle-foreign", sessionID: "idle-foreign-session",
      messages: [userMessage("u1", "foreign location probe")], idleCooldownMs: 60,
    })
    fixture.feed.push(idleEvent("idle-foreign-session", join(root, "idle-elsewhere"), "ws-idle-foreign"))
    await sleep(40)
    assert.equal(compactHookCalls(fixture.spawned), 0,
      "criterion: an idle event from another directory must not capture for this location")
    assert.equal(await heartbeatExists(stateRoot), false,
      "criterion: an idle event from another location must not write the shared heartbeat file")
    fixture.feed.push(idleEvent("idle-foreign-session", directory, "ws-idle-foreign"))
    const captured = await waitFor(async () => compactHookCalls(fixture.spawned) > 0)
    assert.equal(captured, true,
      "criterion: a foreign location's idle must not hold this location's cooldown open forever")
    await fixture.cleanup()
  } finally {
    delete globalThis.Bun
  }
})

test("the cooldown fire still honours a closed needsFlush gate", async () => {
  // Regression this catches: the debounce flush skipping the markCaptured watermark, or
  // capturing a session whose gate is closed. Red if the cooldown fire spawns kin for a
  // session whose needsFlush gate is closed, or never records the captured watermark.
  // The gate is forced open first so a fire that skipped the watermark cannot pass.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-idle-gate-state-"))
  const directory = join(root, "idle-gate-proj")
  const store = createJournalStore(stateRoot, directory)
  const captured = [userMessage("u1", "already captured content")]
  const capturedText = serializeMessage(captured[0])
  await seedJournal(store, "idle-gate-session", [{
    key: messageKey(captured[0], capturedText), id: "u1", source: capturedText, topic: "idle gate",
    chunks: [{
      body: capturedText, state: "pending", attempts: 1,
      nextAttemptAt: Date.now() + 3_600_000, firstSeenAt: Date.now(),
    }],
  }])
  const spawned = spawnRecorder()
  try {
    const fixture = await idleCooldownFixture({
      moduleUrl: compactionUrl("idle-gate"),
      stateRoot, directory, workspaceID: "ws-idle-gate", sessionID: "idle-gate-session",
      messages: captured, idleCooldownMs: 60,
    })
    assert.equal(needsFlush(captured, await store.read("idle-gate-session"), { minCaptureChars: 0 }), true,
      "fixture is wrong: the gate already reports no new content, so zero kin proves nothing")
    fixture.feed.push(idleEvent("idle-gate-session", directory, "ws-idle-gate"))
    const fired = await waitFor(async () => {
      const journal = await store.read("idle-gate-session")
      return journal.messages.some((item) => item.captured === true) &&
        needsFlush(captured, journal, { minCaptureChars: 0 }) === false
    })
    assert.equal(fired, true,
      "criterion: the cooldown fire must still apply the markCaptured watermark")
    assert.equal(compactHookCalls(spawned), 0,
      "criterion: a session whose needsFlush gate is closed must not be captured at the cooldown fire")
    await fixture.cleanup()
  } finally {
    delete globalThis.Bun
  }
})

test("deleting a session pending in the cooldown flushes it before the drain", async () => {
  // Regression this catches: the widened tail-loss window, where a session deleted
  // inside the cooldown is drained from the stored journal and its recent live turns
  // are never captured. Red if session.deleted for a pending session does not run the
  // live includeRecent capture, or reads session context after the journal is dropped.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-idle-delete-state-"))
  const directory = join(root, "idle-delete-proj")
  const spawned = spawnRecorder()
  const warnings = []
  const realWarn = console.warn
  console.warn = (...args) => { warnings.push(args.join(" ")) }
  try {
    const fixture = await idleCooldownFixture({
      moduleUrl: compactionUrl("idle-delete"),
      stateRoot, directory, workspaceID: "ws-idle-delete", sessionID: "idle-delete-session",
      messages: [userMessage("u1", "recent turn before deletion")], idleCooldownMs: 400,
    })
    try {
      fixture.feed.push(idleEvent("idle-delete-session", directory, "ws-idle-delete"))
      await sleep(30)
      assert.equal(compactHookCalls(fixture.spawned), 0,
        "premise: the session must still be pending inside the cooldown window")
      fixture.feed.push({
        type: "session.deleted", data: { sessionID: "idle-delete-session" },
        location: { directory, workspaceID: "ws-idle-delete" },
      })
      // The deleted handler's capture is asynchronous (enqueue -> flushJournal -> kin
      // child), so await the spawn itself: journal absence proves nothing, because the
      // file is only written by that same capture.
      const captured = await waitFor(() => fixture.spawned.some((c) => c.args.includes("compact-hook") && String(c.input || "").includes("recent turn before deletion")), 300, 5)
      assert.equal(captured, true,
        "criterion: session.deleted for a pending session must capture its recent turns before the drain")
      const store = createJournalStore(stateRoot, directory)
      const journalFile = join(store.dir,
        `${createHash("sha256").update("idle-delete-session").digest("hex")}.json`)
      const dropped = await waitFor(async () => {
        try {
          await access(journalFile)
          return false
        } catch {
          return true
        }
      }, 100, 5)
      assert.equal(dropped, true, "criterion: the deleted session's journal must still be dropped")
      await waitForLog(warnings, /idle-delete-session.*dropped/,
        "criterion: the deleted session's journal")
      // Cross the 400ms cooldown, plus a margin for a loaded machine, so the timer the
      // delete left running fires INSIDE this window. The recorder is re-read here, not
      // from a snapshot taken before the sleep, which would hide a late spawn.
      // Red if the abandoned timer re-captures the session — that happens if a change
      // re-adds it to pendingIdle, or if the timer fires before the delete drains the set.
      // Nothing downstream would suppress that second capture: the delete path never calls
      // markCaptured, so needsFlush (index.js:624) still reports the turn as new.
      await sleep(650)
      const liveAfter = fixture.spawned
        .filter(({ args }) => args.includes("compact-hook"))
        .filter(({ input }) => typeof input === "string" && input.includes("recent turn before deletion"))
      assert.equal(liveAfter.length, 1,
        `criterion: the deleted session must be flushed once, not again by the abandoned cooldown timer (found ${liveAfter.length})`)
    } finally {
      await fixture.cleanup()
    }
  } finally {
    console.warn = realWarn
    delete globalThis.Bun
  }
})

test("the compaction hook is not debounced by the idle cooldown", async () => {
  // Regression this catches: the cooldown wrapping every trigger instead of only
  // session.execution.succeeded (the runtime turn-completion event). Red if the compaction
  // hook's capture is delayed by idleCooldownMs or
  // never runs while the machine is inside the cooldown window.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-idle-compact-state-"))
  const directory = join(root, "idle-compact-proj")
  const hooks = new Map()
  const spawned = spawnRecorder()
  try {
    const mod = await import(compactionUrl("compaction-hook-not-debounced"))
    const ctx = {
      options: {
        ...options, prime: false, minCaptureChars: 0, dropRecentTurns: 0,
        chunkTimeoutMs: 5000, compactChunkTimeoutMs: 1000, captureOnCompact: true,
        stateRoot, idleCooldownMs: 5000,
      },
      location: { directory, workspaceID: "ws-idle-compact", project: { directory } },
      session: {
        async context() { return [userMessage("u1", "compaction hook capture")] },
        async hook(name, callback) { hooks.set(name, callback) },
      },
      event: { subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }) },
    }
    const cleanup = await mod.default.setup(ctx)
    await hooks.get("compaction")({ sessionID: "idle-compact-session", system: [], messages: [] })
    const captured = await waitFor(async () => compactHookCalls(spawned) > 0, 40, 5)
    assert.equal(captured, true,
      "criterion: the compaction hook must capture immediately regardless of idleCooldownMs")
    await cleanup()
  } finally {
    delete globalThis.Bun
  }
})

// --- compaction must not block on capture (ACCEPTANCE.md) ----------------------------
// Criterion 1. Regression this catches: the deployed config silently reverting to the
// default captureOnCompact true, so every compaction runs a knowledge capture inline.
// RED on current code: opencode.json has no captureOnCompact key at all, so the assert
// below reads undefined !== false.
test("the deployed config disables capture-on-compaction", async () => {
  const config = JSON.parse(await readFile(new URL("../opencode.json", import.meta.url), "utf8"))
  const entry = config.plugin.find((item) => Array.isArray(item) && item[0] === "./plugins/kindex-compaction")
  assert.ok(entry, "opencode.json has no ./plugins/kindex-compaction plugin entry")
  assert.equal(entry[1].captureOnCompact, false,
    `criterion: opencode.json must set "captureOnCompact": false (found ${JSON.stringify(entry[1].captureOnCompact)})`)
})

// Criteria 2 and 5. Regression this catches: the compaction-triggered capture waiting on
// the machine-wide .kin-lock with the default KIN_LOCK_WAIT_MS (900000) and then spawning
// kin anyway. RED on current code: with the lock held by another process, the hook's
// capture blocks past the short bound and records a compact-hook spawn, and the chunk is
// taken off pending (inflight, attempts incremented, backoff set) instead of staying
// pending.
test("a compaction capture skips instead of waiting when the machine-wide kin lock is held", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-compact-lock-state-"))
  const directory = join(root, "compact-lock-proj")
  const releaseLock = await holdKinLock(stateRoot)
  let hookCall
  try {
    const fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=compact-lock",
      stateRoot, directory, workspaceID: "ws-compact-lock", sessionID: "compact-lock-session",
      messages: [userMessage("u1", "compaction capture while lock is held")],
      idleCooldownMs: 0,
      // Deliberately small: the production lock wait is KIN_LOCK_WAIT_MS (900000), so
      // without this the hook would block on the held lock instead of skipping.
      extraOptions: { captureOnCompact: true, interactiveLockWaitMs: 250 },
    })
    const hooks = fixture.hooks
    const startedAt = Date.now()
    // Do not await the hook: on current code it blocks for KIN_LOCK_WAIT_MS (900000),
    // which would hang the run instead of reporting a red test. Race it against the
    // bound so the failure is fast, and swallow a late rejection so it cannot surface
    // as an unhandled rejection after the test ends.
    hookCall = hooks.get("compaction")({ sessionID: "compact-lock-session", system: [], messages: [] })
    hookCall.catch(() => {})
    const outcome = await Promise.race([
      hookCall.then(() => "hook"),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 5000)),
    ])
    const elapsed = Date.now() - startedAt
    assert.equal(outcome, "hook",
      "criterion: the compaction capture must return within the interactive lock wait instead of blocking on the 15-minute machine-wide wait")
    assert.ok(elapsed < 5_000,
      `criterion: the compaction hook must return within ~interactiveLockWaitMs while the lock is held (took ${elapsed}ms)`)
    assert.equal(compactHookCalls(fixture.spawned), 0,
      "criterion: a lock-busy compaction must spawn no kin compact-hook child")

    const store = createJournalStore(stateRoot, directory)
    const journal = await store.read("compact-lock-session")
    const journaled = journal.messages.find((item) => item.id === "u1")
    assert.ok(journaled, "criterion: criterion 5 — the skipped capture must still journal the message body")
    assert.ok(journaled.source.includes("compaction capture while lock is held"),
      "criterion: criterion 5 — the journaled source must hold the message body for a later flush")
    assert.ok(journaled.chunks.length > 0, "criterion: criterion 5 — the skipped capture must still chunk the source")
    for (const chunk of journaled.chunks) {
      assert.equal(chunk.state, "pending",
        `criterion: a lock-busy skip must leave the chunk pending (found ${chunk.state})`)
      assert.equal(chunk.attempts, 0,
        `criterion: a lock-busy skip must not increment attempts (found ${chunk.attempts})`)
      assert.ok(!(chunk.nextAttemptAt > Date.now()),
        `criterion: a lock-busy skip must set no backoff nextAttemptAt (found ${chunk.nextAttemptAt})`)
    }
    await fixture.cleanup()
  } finally {
    // On the red path hookCall is still pending on the 15-minute lock wait and the
    // plugin offers no hook-level cancellation (cleanup only aborts the event
    // controller). Awaiting it here would reintroduce the hang, so it is detached
    // with its rejection swallowed; the race timer is short-lived.
    hookCall?.catch(() => {})
    await releaseLock()
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// Criterion 3. Regression this catches: capture being disabled at the hook level rather
// than at the config level, which would take the durable-memory injection down with it.
// GREEN before and after — the hook must still call kin context and push the block for
// BOTH captureOnCompact settings.
test("the compaction hook still injects durable memory with captureOnCompact false", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-compact-context-state-"))
  const directory = join(root, "compact-context-proj")
  const hooks = new Map()
  let cleanup
  // The recorder installs globalThis.Bun, so it must be in place before setup(): the
  // plugin resolves directory as project.directory || directory, which is `directory`
  // here, and the recorder captures every spawn unconditionally.
  const spawned = spawnRecorder()
  try {
    const mod = await import("../plugins/kindex-compaction/index.js?instance=compact-context")
    const ctx = {
      options: {
        ...options, prime: false, minCaptureChars: 0, dropRecentTurns: 0,
        chunkTimeoutMs: 5000, compactChunkTimeoutMs: 1000, captureOnCompact: false,
        stateRoot,
      },
      location: { directory, workspaceID: "ws-compact-context", project: { directory } },
      session: {
        async context() { return [userMessage("u1", "which decisions should we preserve")] },
        async hook(name, callback) { hooks.set(name, callback) },
      },
      event: { subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }) },
    }
    cleanup = await mod.default.setup(ctx)
    const event = { sessionID: "compact-context-session", system: [], messages: [] }
    await hooks.get("compaction")(event)
    assert.ok(spawned.some(({ args }) => args.includes("context")),
      `criterion: the compaction hook must still call kin context (spawned=${spawned.map(({ args }) => args.join(" ")).join(" | ")})`)
    assert.ok(messageTexts(event).some((text) => text.startsWith("Durable project memory from Kindex:\n\n")),
      "criterion: the compaction hook must still append the durable-memory block to event.messages")
    assert.deepEqual(event.system, [],
      "criterion: the durable-memory block must stay out of the system prompt")
    assert.equal(compactHookCalls(spawned), 0,
      "criterion: captureOnCompact false must not spawn a compact-hook child")
    await cleanup()
  } finally {
    await cleanup?.()
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// Criterion 4. Regression this catches: the shortened lock wait being applied to the
// background capture paths too, so an idle capture that finds the lock busy skips its
// chunks instead of waiting for the other process's kin child to finish.
// GREEN before and after — the idle path keeps the full KIN_LOCK_WAIT_MS wait.
test("idle capture still waits for the machine-wide lock instead of skipping its chunks", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-idle-lock-state-"))
  const directory = join(root, "idle-lock-proj")
  const releaseLock = await holdKinLock(stateRoot)
  let fixture
  try {
    const spawned = spawnRecorder()
    fixture = await idleCooldownFixture({
      moduleUrl: compactionUrl("idle-lock"),
      stateRoot, directory, workspaceID: "ws-idle-lock", sessionID: "idle-lock-session",
      messages: [userMessage("u1", "idle capture while lock is held")],
      idleCooldownMs: 0,
      // Deliberately tiny: if the idle path ever adopts the interactive wait, it gives up
      // here and the capture below never happens.
      extraOptions: { interactiveLockWaitMs: 250 },
    })
    fixture.feed.push(idleEvent("idle-lock-session", directory, "ws-idle-lock"))
    await sleep(500)
    assert.equal(compactHookCalls(fixture.spawned), 0,
      "premise: the held lock must keep the idle capture from spawning kin")
    await releaseLock()
    const captured = await waitFor(async () => compactHookCalls(fixture.spawned) > 0, 4_000, 25)
    assert.equal(captured, true,
      "criterion: the idle path must keep the full KIN_LOCK_WAIT_MS wait and capture once the lock frees")
    await fixture.cleanup()
  } finally {
    await fixture?.cleanup()
    await releaseLock()
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// Criterion 4. Regression this catches: the shortened wait being applied to the
// session.deleted tail capture, so a tail flush that finds the lock busy drops its
// chunks to a skip and the deleted session's backlog is stranded.
// GREEN before and after — the tail capture keeps the full KIN_LOCK_WAIT_MS wait.
test("the deleted-session tail capture still waits for the machine-wide lock", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-tail-lock-state-"))
  const directory = join(root, "tail-lock-proj")
  const store = createJournalStore(stateRoot, directory)
  const message = userMessage("u1", "tail capture while the lock is held")
  const text = serializeMessage(message)
  await seedJournal(store, "tail-lock-session", [{
    key: messageKey(message, text), id: "u1", source: text, topic: "tail lock",
    chunks: [{ body: text, state: "pending", attempts: 0, nextAttemptAt: 0, firstSeenAt: Date.now() }],
  }])
  const releaseLock = await holdKinLock(stateRoot)
  let fixture
  try {
    const spawned = spawnRecorder()
    fixture = await idleCooldownFixture({
      moduleUrl: compactionUrl("tail-lock"),
      stateRoot, directory, workspaceID: "ws-tail-lock", sessionID: "tail-lock-session",
      messages: [message], idleCooldownMs: 0,
      extraOptions: { interactiveLockWaitMs: 250 },
    })
    fixture.feed.push({
      type: "session.deleted", data: { sessionID: "tail-lock-session" },
      location: { directory, workspaceID: "ws-tail-lock" },
    })
    await sleep(500)
    assert.equal(compactHookCalls(spawned), 0,
      "premise: the held lock must keep the tail capture from spawning kin")
    await releaseLock()
    const captured = await waitFor(async () => compactHookCalls(spawned) > 0, 4_000, 25)
    assert.equal(captured, true,
      "criterion: the deleted-session tail must keep the full KIN_LOCK_WAIT_MS wait and capture once the lock frees")
    await fixture.cleanup()
  } finally {
    await fixture?.cleanup()
    await releaseLock()
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// Criterion 4. Regression this catches: the one-kin-child serialisation being relaxed on
// the background paths along with the shortened compaction wait. GREEN before and after —
// mirrors the existing cross-instance serialisation guards, for the idle and tail paths.
test("idle and deleted-tail capture never run two kin children at once", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-serial-state-"))
  const dirA = join(root, "serial-a")
  const dirB = join(root, "serial-b")
  let active = 0
  let peak = 0
  const gates = []
  const inner = spawnRecorder()
  globalThis.Bun = {
    spawn(args, spawnOptions) {
      if (!args.includes("compact-hook")) return inner.spawn(args, spawnOptions)
      active++
      peak = Math.max(peak, active)
      return {
        stdout: readableStream("# Kindex: staged 1"),
        stderr: readableStream(""),
        exited: new Promise((resolve) => gates.push(() => { active--; resolve(0) })),
        kill() {},
      }
    },
  }
  try {
    const a = await idleCooldownFixture({
      moduleUrl: compactionUrl("serial-a"),
      stateRoot, directory: dirA, workspaceID: "ws-serial", sessionID: "serial-session-a",
      messages: [userMessage("u1", "serialised idle capture a")], idleCooldownMs: 0,
    })
    const b = await idleCooldownFixture({
      moduleUrl: compactionUrl("serial-b"),
      stateRoot, directory: dirB, workspaceID: "ws-serial", sessionID: "serial-session-b",
      messages: [userMessage("u1", "serialised idle capture b")], idleCooldownMs: 0,
    })
    try {
      a.feed.push(idleEvent("serial-session-a", dirA, "ws-serial"))
      const firstStarted = await waitFor(async () => active > 0)
      assert.equal(firstStarted, true, "premise: the first instance never started a kin child")
      b.feed.push({
        type: "session.deleted", data: { sessionID: "serial-session-b" },
        location: { directory: dirB, workspaceID: "ws-serial" },
      })
      await sleep(200)
      assert.equal(peak, 1,
        `criterion: an idle capture and a deleted-tail capture must not overlap kin children (peak=${peak})`)
      const drain = async () => {
        const settled = await waitFor(async () => gates.length > 0, 400, 25)
        if (settled) gates.shift()()
        return settled
      }
      while (await drain()) { /* release each serialised child as it starts */ }
      assert.equal(peak, 1,
        `criterion: kin children stay serialised for the whole capture (peak=${peak})`)
      await Promise.all([a.cleanup(), b.cleanup()])
    } finally {
      // Every gated child must be released even when an assertion above throws, otherwise
      // a pending exited promise stays on the module-scope kinChain.
      while (gates.length) gates.shift()()
      await Promise.all([a.cleanup(), b.cleanup()])
    }
  } finally {
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// --- close three idle-cooldown gaps (ACCEPTANCE.md criteria 1-3) ---------------------
// All three are RED on current code: each pins a behaviour that does not exist yet in
// plugins/kindex-compaction/index.js. The three use distinct module instances, state
// roots, and directories, so a leaked timer or kin child from one cannot settle into
// another's recorder.

// Criterion 1 + criterion 4. Regression this catches: session.execution.started touches
// the heartbeat exactly once (index.js:781-790) and OpenCode sends it once per turn, so a
// turn that outlives idleCooldownMs has an aged heartbeat by the time the debounce fires
// and gets a kin child running underneath it.
//
// Event stream, per criterion 4: exactly ONE session.execution.started and no end event
// for the whole busy window. Nothing here re-pushes a synthetic heartbeat — OpenCode does
// not produce one, and a test that manufactures one passes against a fix that does not
// work. The turn's duration is real elapsed time, not repeated events.
//
// Red today: the single started touch ages out at COOLDOWN_MS, the armed fire in
// idleQuietThenFlush (index.js:658-671) finds `remaining <= 0`, and flushPendingIdle
// captures while the session is still running — so the no-capture poll below goes red.
// Green with the fix: a non-empty running-session set keeps the heartbeat re-written, so
// the fire keeps re-arming and no spawn can happen.
//
// The second half is the keep-property: the end event must actually remove the session
// from the running set, otherwise a working-looking fix would strand the session and this
// same assertion would go red waiting for a capture that never comes.
test("a turn that outlives the cooldown is never captured under", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-turn-long-state-"))
  const directory = join(root, "turn-long-proj")
  const sessionID = "turn-long-session"
  const COOLDOWN_MS = 300
  // The busy window: 5x the cooldown, so the debounce deadline is crossed at least four
  // times while the turn is still running. Comfortably below the 180s per-test budget.
  //
  // Was 3x, which flaked once in two full-suite runs: the poll reached 27 of its window
  // before a spawn landed, i.e. the re-arm chain slipped by roughly one cooldown under
  // suite load. The extra 2x is slack for that slip and costs 600ms.
  const BUSY_MS = 5 * COOLDOWN_MS
  // Poll step. Far below the cooldown, so a spawn that lands anywhere in the window is
  // caught by the next check.
  const STEP_MS = 20
  // Post-end capture budget: 400 attempts x 10ms = ~4s of wall clock, ~13x the cooldown it
  // waits out. Generous because the fix re-arms for the remaining cooldown after the end
  // event, and the running-set entry must be dropped first.
  const CAPTURE_ATTEMPTS = 400
  let fixture
  try {
    fixture = await idleCooldownFixture({
      moduleUrl: compactionUrl("turn-long"),
      stateRoot, directory, workspaceID: "ws-turn-long", sessionID,
      messages: [userMessage("u1", "a turn that runs past the cooldown")],
      idleCooldownMs: COOLDOWN_MS,
    })
    // Arm the debounce: session.execution.succeeded with a positive cooldown writes the
    // shared heartbeat, joins pendingIdle, and arms the cooldown fire (index.js:793-802).
    fixture.feed.push(idleEvent(sessionID, directory, "ws-turn-long"))
    await sleep(40)
    assert.equal(compactHookCalls(fixture.spawned), 0,
      "premise: an idle event inside the cooldown must not capture yet")
    assert.equal(await heartbeatExists(stateRoot), true,
      "premise: the idle event must write the shared heartbeat")
    // The turn begins. One event, the way OpenCode sends it.
    fixture.feed.push({
      type: "session.execution.started", data: { sessionID },
      location: { directory, workspaceID: "ws-turn-long" },
    })
    // The forbidden outcome, polled across 3x the cooldown with the turn unfinished. The
    // poll reads the live spawn recorder, so a spawn that lands late in the window is
    // caught by the next check; STEP_MS is far below the cooldown, so nothing slips between
    // checks.
    const busyDeadline = Date.now() + BUSY_MS
    let polls = 0
    while (Date.now() < busyDeadline) {
      assert.equal(compactHookCalls(fixture.spawned), 0,
        `criterion: a turn that outlives idleCooldownMs must not be captured underneath it (poll ${polls}, ~${BUSY_MS / COOLDOWN_MS}x the cooldown after a single session.execution.started)`)
      polls++
      await sleep(STEP_MS)
    }
    // Guards against a busy window that silently collapsed to a few polls, which would
    // leave the assertion above with no real window behind it.
    assert.ok(polls >= 4 * COOLDOWN_MS / STEP_MS,
      `premise: the busy window was too short to cross the cooldown five times (polls=${polls}, step=${STEP_MS}ms)`)
    // Let the single started event finish its async handler before the end event is pushed.
    // The subscription loop awaits each event's handler, but the handler reaches its
    // continue only after several awaits, so an immediately following end event could
    // otherwise be processed first and leave the running entry added after it was removed
    // — which would hang the capture assertion below for a reason unrelated to the
    // criterion.
    await sleep(100)
    // The turn ends for real: one end event, which must drop the running entry.
    fixture.feed.push({
      type: "session.execution.succeeded", data: { sessionID },
      location: { directory, workspaceID: "ws-turn-long" },
    })
    const captured = await waitFor(async () => compactHookCalls(fixture.spawned) > 0, CAPTURE_ATTEMPTS, 10)
    assert.equal(captured, true,
      "criterion: an end event must release the session so a full cooldown after it captures — the running set must not hold a finished session busy forever")
  } finally {
    // Declared above the try and every step guarded, so a throw in cleanup() cannot skip
    // the kin-chain reset or the spawn-seam restore. The cooldown/refresh timers are still
    // armed on a red run; cleanup() is what disposes them, and it runs here only.
    try {
      await fixture?.cleanup()
    } catch {}
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// Criterion 1's staleness bound. Regression this catches: a running-session set with no
// age bound, so one lost session.execution.succeeded/.failed/.interrupted holds the shared
// heartbeat busy forever and this machine never captures again.
//
// Same honest stream as the test above: ONE session.execution.started and deliberately no
// end event at all — that missing end event IS the scenario. Red if the staleness bound is
// removed: the entry is never dropped, the refresh timer keeps rewriting the heartbeat, and
// the capture assertion below never sees a spawn. Red the other way too, if the running-turn
// deferral is removed: the premise assertion at DEFER_MS sees the cooldown-only capture.
test("a missed turn-end event cannot block capture forever", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-turn-stale-state-"))
  const directory = join(root, "turn-stale-proj")
  const sessionID = "turn-stale-session"
  const COOLDOWN_MS = 1_000
  // The staleness cap, passed through extraOptions (the implementer adds the DEFAULTS
  // entry; this test must not depend on it). Well under the 180s per-test budget.
  //
  // Deliberately ABOVE the cooldown. The refresh interval is
  // max(50, floor(COOLDOWN_MS/4)) = 250ms (index.js:738). While the entry is live the
  // heartbeat is rewritten every tick, so a plugin that defers correctly cannot capture
  // before the entry is dropped; putting the cap above COOLDOWN_MS is what makes the
  // deferral assertion below non-vacuous.
  const RUNNING_MAX_MS = 2_000
  // index.js:738 for this cooldown.
  const REFRESH_MS = Math.max(50, Math.floor(COOLDOWN_MS / 4))
  // When the "still deferred" assertion is checked, measured from the started event: 1_800ms.
  // Two bounds must hold at once, and both are arithmetic, not measurement:
  //
  //   1. T_defer > COOLDOWN_MS. 1_800 > 1_000, margin 800ms = 3.2 intervals. This is the
  //      premise the previous round deleted: a plugin with NO running-turn deferral at all
  //      (session.execution.started never marks the machine busy) leaves the last heartbeat
  //      touch at the idle event, so it captures at ~COOLDOWN_MS = 1_000ms, comfortably
  //      before 1_800ms, and the assertion below goes red. Check any T_defer <=
  //      COOLDOWN_MS and that same mutant passes, which is how the criterion was lost.
  //
  //   2. RUNNING_MAX_MS + COOLDOWN_MS - T_defer >= 4 * REFRESH_MS. The entry is dropped on
  //      the first tick at age > RUNNING_MAX_MS, so the drop tick is in [2_000, 2_250]. That
  //      tick returns at index.js:726-729 WITHOUT touching the heartbeat, so the last touch
  //      is the previous tick, at dropTick - REFRESH_MS <= RUNNING_MAX_MS = 2_000ms. Capture
  //      then needs a full quiet cooldown after that touch, so the earliest legitimate
  //      capture is >= RUNNING_MAX_MS + COOLDOWN_MS = 3_000ms. Margin = 3_000 - 1_800 =
  //      1_200ms = 4.8 intervals, so Linux timer granularity cannot flip this either way.
  const DEFER_MS = 1_800
  // Poll step, used by the post-drop capture poll below. Well under both the cooldown and
  // the cap, so a spawn is noticed as soon as it lands.
  const STEP_MS = 20
  // Post-drop capture budget: 400 attempts x 20ms = ~8s of wall clock, 8x the cooldown and
  // 4x the cap it waits out. The poll's first check is ~1_800ms after the started event, so
  // the window also covers the earliest legitimate capture (~3.0s) and the latest the
  // refresh timer can push it (~3.25s, plus the cooldown re-arm and spawn-recorder lag) with
  // roughly 5s of slack. Wide margins on both sides so the staleness drop is not a coin
  // flip against the refresh timer.
  const CAPTURE_ATTEMPTS = 400
  let fixture
  try {
    fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=turn-stale",
      stateRoot, directory, workspaceID: "ws-turn-stale", sessionID,
      messages: [userMessage("u1", "a turn whose end event never arrived")],
      idleCooldownMs: COOLDOWN_MS,
      extraOptions: { runningTurnMaxMs: RUNNING_MAX_MS },
    })
    fixture.feed.push(idleEvent(sessionID, directory, "ws-turn-stale"))
    await sleep(40)
    assert.equal(compactHookCalls(fixture.spawned), 0,
      "premise: an idle event inside the cooldown must not capture yet")
    // One started event, and this is the last event this session ever receives.
    fixture.feed.push({
      type: "session.execution.started", data: { sessionID },
      location: { directory, workspaceID: "ws-turn-stale" },
    })
    // Premise: the running entry really does hold the machine busy past the point where the
    // cooldown alone would have captured. Without this, a capture that arrived at ~the
    // cooldown would pass for the wrong reason (no running-turn deferral at all) and the
    // criterion would be untested.
    await sleep(DEFER_MS)
    assert.equal(compactHookCalls(fixture.spawned), 0,
      `criterion: while the turn is still held running, the cooldown must keep deferring the capture (checked ${DEFER_MS}ms, ${(DEFER_MS / COOLDOWN_MS).toFixed(2)}x the cooldown and ${(DEFER_MS / RUNNING_MAX_MS).toFixed(2)}x the cap, after one session.execution.started; a plugin with no running-turn deferral captures at ~${COOLDOWN_MS}ms, earliest legitimate capture is ~${RUNNING_MAX_MS + COOLDOWN_MS}ms, ${RUNNING_MAX_MS + REFRESH_MS + COOLDOWN_MS}ms at the latest)`)
    // Then the entry goes stale and is dropped on a refresh tick, so capture resumes even
    // though no end event ever arrives.
    const captured = await waitFor(async () => compactHookCalls(fixture.spawned) > 0, CAPTURE_ATTEMPTS, STEP_MS)
    assert.equal(captured, true,
      `criterion: a running-turn entry older than runningTurnMaxMs must be dropped so a missed end event cannot block capture forever (no compact-hook spawn within ~8s of a turn started with runningTurnMaxMs=${RUNNING_MAX_MS}ms)`)
  } finally {
    try {
      await fixture?.cleanup()
    } catch {}
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// Criterion 2. Regression this catches: pendingIdle is an in-memory Set (index.js:562)
// and the dispose handler (index.js:778-782) drops it without flushing, so a debounced
// idle session has NOTHING on disk — sweepOnce cannot recover it either, and a session
// ending within idleCooldownMs of OpenCode closing is never captured. Red if the journal
// file for the pending session is absent, or present but without the turn's serialized
// text, before the cooldown elapses.
test("a debounced idle session is journalled on disk before the cooldown elapses", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-idle-disk-state-"))
  const directory = join(root, "idle-disk-proj")
  const sessionID = "idle-disk-session"
  const message = userMessage("u1", "debounced turn written to disk")
  const serialized = serializeMessage(message)
  // Comfortably longer than the journal poll below, so the poll window and the no-spawn
  // assertion both sit well inside the cooldown. The fixture is disposed before the
  // cooldown can elapse, which is what keeps a late capture out of a later test's
  // recorder.
  const COOLDOWN_MS = 1_500
  // The journal poll's wall-clock budget: 40 attempts x 10ms = ~400ms. It must stay far
  // below COOLDOWN_MS, because the assertion is only meaningful if the poll window closes
  // before any cooldown flush could begin — flushJournal writes the journal at
  // index.js:428 and spawns kin at :435, so a poll that reaches the deadline would be
  // satisfied by the real cooldown flush and pass for the wrong reason.
  const POLL_MS = 400
  const journalFile = join(
    createJournalStore(stateRoot, directory).dir,
    `${createHash("sha256").update(sessionID).digest("hex")}.json`,
  )
  let fixture
  try {
    const spawned = spawnRecorder()
    fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=idle-disk",
      stateRoot, directory, workspaceID: "ws-idle-disk", sessionID,
      messages: [message], idleCooldownMs: COOLDOWN_MS,
    })
    fixture.feed.push(idleEvent(sessionID, directory, "ws-idle-disk"))
    const journalled = await waitFor(async () => {
      try {
        return (await readFile(journalFile, "utf8")).includes(serialized)
      } catch {
        return false
      }
    }, POLL_MS / 10, 10)
    assert.equal(journalled, true,
      `criterion: a debounced idle flush must write the session's serialized turns to the on-disk journal immediately, without capturing (looked for ${journalFile})`)
    // Reached ~400ms after the idle event, i.e. with over a second of the 1500ms cooldown
    // still unspent, and the poll window itself closed a full second before the deadline.
    // A zero spawn count here is therefore a real "written without capturing", not a race
    // the cooldown flush happened to lose.
    assert.equal(compactHookCalls(fixture.spawned), 0,
      "criterion: journalling a debounced idle session must not capture it early")
    // Disposed only in the finally, before the cooldown can elapse.
  } finally {
    await fixture?.cleanup()
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// Criterion 3. Regression this catches: in the session.deleted path the recent-turn
// capture (index.js:757-764) shares the handler's try, so a ctx.session.context()
// rejection skips the flushStoredJournal enqueue at :765 and the catch at :776 retains
// the journal, stranding a 2.4.5 SessionNotFoundError (HTTP 404) backlog forever. Red if
// the deleted session's journal is still on disk after the handler has finished, if the
// stored backlog was never captured, or if the failed tail capture goes unlogged.
//
// The premise must reach that branch: it is gated on pendingIdle.has(sessionID), so the
// session has to be genuinely pending inside a POSITIVE cooldown when session.deleted
// arrives (the setup the test at tests:2782 uses). With idleCooldownMs 0 the
// session.execution.succeeded handler captures at once and never populates pendingIdle,
// the branch is unreachable, and the test asserts nothing about the criterion.
//
// The drain-failure safety property (a failing drain retains the journal) is pinned by
// the existing test at tests:757, which is unchanged.
test("a deleted session's journal drains even when the recent-turn capture fails", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-tail-fail-state-"))
  const directory = join(root, "tail-fail-proj")
  const sessionID = "tail-fail-session"
  const backlog = [userMessage("u-seed", "stored backlog awaiting the drain")]
  const backlogText = serializeMessage(backlog[0])
  // Declared outside the try: the finally must read it, and nothing in the finally may
  // depend on a binding the try creates.
  let fixture
  try {
    // The backlog chunk is deliberately DUE (nextAttemptAt 0), so the drain really
    // captures it: the criterion's "drain regardless" is then observable as a spawn, not
    // as the absence of one.
    //
    // It is also deliberately NOT YET DUE for the startup sweep (index.js:810 ->
    // sweepOnce, index.js:163-176). That sweep runs against this very file the moment the
    // plugin is set up, before any event is fed, and with a failing session.context() its
    // ctx.capture logs `sweep skipped <sessionID>` and leaves the journal alone. Two
    // consequences, both pinned below: the sweep's line names this session and must never
    // satisfy the tail-capture assertion, and the sweep must not consume this chunk, or
    // the drain would have nothing to spawn. The sweep's only filter is the FILE mtime
    // against sweepStaleMs (index.js:168-172), so the file is backdated well past that
    // window and extraOptions pins sweepStaleMs far below the backdate; the chunk's own
    // firstSeenAt stays recent so abandonChunks leaves it pending for the drain.
    await seedJournal(createJournalStore(stateRoot, directory), sessionID, [{
      key: messageKey(backlog[0], backlogText), id: "u-seed", source: backlogText, topic: "tail fail",
      chunks: [{
        body: backlogText, state: "pending", attempts: 0, nextAttemptAt: 0,
        // Born now: well inside abandonAfterMs, so the drain finds it pending and due.
        firstSeenAt: Date.now(),
      }],
    }])
    const journalFile = join(
      createJournalStore(stateRoot, directory).dir,
      `${createHash("sha256").update(sessionID).digest("hex")}.json`,
    )
    // Backdated two days, so the startup sweep sees the file as stale and takes it —
    // the same backdate the sweep test at tests:1293 uses.
    const stale = new Date(Date.now() - 48 * 3600 * 1000)
    await utimes(journalFile, stale, stale)
    const spawned = spawnRecorder()
    fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=tail-fail",
      stateRoot, directory, workspaceID: "ws-tail-fail", sessionID,
      // A positive cooldown is what makes the session pending, which is what makes the
      // branch this criterion is about reachable. Comfortably longer than everything this
      // test does, so the cooldown timer can never flush ahead of the delete; cleanup()
      // in the finally disposes the plugin and clears it.
      messages: backlog, idleCooldownMs: 5_000,
      // Pins the sweep's staleness window far below the backdate above, so the sweep
      // definitely takes this journal rather than skipping it as fresh.
      extraOptions: { sweepStaleMs: 60_000 },
      // The session is gone: 2.4.5 raises SessionNotFoundError (HTTP 404) rather than
      // returning an empty list, so the recent-turn capture must fail, not return [].
      contextFails: true,
    })
    const lines = []
    const realWarn = console.warn
    const realError = console.error
    const record = (...args) => lines.push(args.map(String).join(" "))
    console.warn = record
    console.error = record
    try {
      // Put the session in pendingIdle: with a positive cooldown,
      // session.execution.succeeded defers capture and joins the pending set
      // (index.js:793-802). Without this the delete handler's tail branch is skipped and
      // the criterion's code never runs.
      fixture.feed.push(idleEvent(sessionID, directory, "ws-tail-fail"))
      // Premise, before the console is captured: the startup sweep has taken this journal
      // and failed on the same session.context() seam, which is exactly the line that
      // must not be allowed to stand in for the tail-capture log below.
      const swept = await waitFor(async () => lines.some((line) =>
        line.includes("sweep skipped") && line.includes(sessionID)), 400, 10)
      assert.equal(swept, true,
        "premise: the startup sweep must have attempted this stale journal and failed on the gone session (captured lines=[])")
      assert.equal(compactHookCalls(spawned), 0,
        "premise: the startup sweep must not have captured the seeded backlog, or the drain has nothing left to prove")
      assert.equal(await access(journalFile).then(() => true, () => false), true,
        "premise: a failed sweep must leave the journal on disk for the delete path to drain")
      // Still inside the cooldown, so the session is genuinely pending.
      fixture.feed.push({
        type: "session.deleted", data: { sessionID },
        location: { directory, workspaceID: "ws-tail-fail" },
      })
      // Settle on the drain's real effects, in order, the way the neighbouring deletion
      // tests at tests:757 and tests:2782 do: (1) the drain's own kin child, carrying the
      // backlog text, (2) the journal file gone. Both are outputs the plugin produces, so
      // neither depends on its internal state. Removal is the LAST thing the drain does
      // (store.remove after flushStoredJournal reports no failure), so observing it means
      // the handler's chain has run past this session's work and the module-scope kinChain
      // is no longer held by it — which is what keeps a later test's withGlobalKinLock from
      // waiting on this one. The spawn gate is already open: the fixture's recorder resolves
      // exited immediately, so there is nothing here to release before cleanup.
      const backlogCaptured = await waitFor(
        async () => spawned.some(({ args, input }) =>
          args.includes("compact-hook") && typeof input === "string" && input.includes("stored backlog awaiting the drain")),
        400, 10)
      assert.equal(backlogCaptured, true,
        `criterion: the drain must still capture the stored backlog after the recent-turn read fails (spawned=${spawned.map(({ args }) => args.join(" ")).join(" | ")})`)
      const removed = await waitFor(async () => {
        try {
          await access(journalFile)
          return false
        } catch {
          return true
        }
      }, 400, 10)
      assert.equal(removed, true,
        "criterion: a failing ctx.session.context() read must not prevent flushStoredJournal from draining and removing the deleted session's journal")
      // The criterion also requires a log line naming the failed tail capture. It is only
      // meaningful once the drain has finished, so it is checked last. The match is on the
      // branch's own wording plus this session: the startup sweep's `sweep skipped` line
      // and the debounce write's failure line both name the same session and both come
      // from a failing session.context(), so either would satisfy a looser match.
      await waitForLog(lines, /^(?=.*tail capture failed for deleted session)(?=.*tail-fail-session).*$/,
        `criterion: the failed recent-turn capture`)
    } finally {
      console.warn = realWarn
      console.error = realError
    }
  } finally {
    // Nothing here reads anything declared inside the try, and no step may skip the ones
    // after it: cleanup() restores the process-global spawn seam and
    // resetKinLockForTests() drops the module-scope kinChain, and a later test that runs
    // against a stale Bun or a pending chain hangs instead of failing. Each step is guarded
    // so a throw in one cannot strand the rest.
    try {
      await fixture?.cleanup()
    } catch {}
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// --- production defaults for the debounce persist and the idle gate (ACCEPTANCE.md
// criteria 2 and 3) -------------------------------------------------------------------
// The values the deployed config actually runs with. The shared fixture passes
// dropRecentTurns: 0 and minCaptureChars: 0, which hides both defects: with 0 dropped
// turns the debounce persist writes every turn, and with a 0 size gate the gate is open
// before the needsFlush fallback can matter. Criterion 4 requires these tests to use the
// deployed numbers, so they are passed through extraOptions and the fixture defaults are
// left alone for the 72 tests above.
const DEPLOYED_DROP_RECENT_TURNS = 2
const DEPLOYED_MIN_CAPTURE_CHARS = 6000

// Criterion 2. Regression this catches: the debounce persist calls flushJournal with
// persistOnly: true and includeRecent left false (index.js:632-641), so its candidate set
// goes through idleMessages(source, options.dropRecentTurns) (index.js:413) and the last
// dropRecentTurns user turns are never written. With the deployed default of 2, a
// two-prompt session writes NOTHING to disk, which is the exact shutdown gap the debounce
// persist was added to close.
//
// Red today: the poll below looks for the LAST turn's serialized text and finds the file
// absent for its whole window. Green with the fix: persistOnly persists with
// includeRecent: true, so the last turn is on disk. The falsifier is dropping
// includeRecent from the persistOnly call site again.
//
// The no-spawn assertion is what keeps this honest: persistOnly returns at index.js:432,
// before limit and chunkTimeoutMs are consulted, so includeRecent may widen the candidate
// set but must never turn the debounce into a capture.
test("the debounce persist writes the last turn with the deployed drop-recent-turns", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-debounce-recent-state-"))
  const directory = join(root, "debounce-recent-proj")
  const sessionID = "debounce-recent-session"
  // Two short prompts, so the deployed dropRecentTurns: 2 excludes BOTH of them from the
  // idle candidate set. One prompt would prove less: a one-turn session is excluded by any
  // dropRecentTurns >= 1, so two turns are what pins the deployed value specifically.
  const first = userMessage("u1", "first short prompt of the session")
  const last = userMessage("u2", "the last turn must reach the disk")
  const lastText = serializeMessage(last)
  // Comfortably longer than the poll window, so every assertion below runs while the
  // cooldown is still unspent and the real cooldown flush cannot be what satisfies the
  // poll. cleanup() in the finally disposes the plugin before the deadline.
  const COOLDOWN_MS = 1_500
  // ~400ms of wall clock, i.e. under a third of the cooldown. A poll that reached the
  // cooldown deadline would be satisfied by the real flush and pass for the wrong reason.
  const POLL_MS = 400
  const journalFile = join(
    createJournalStore(stateRoot, directory).dir,
    `${createHash("sha256").update(sessionID).digest("hex")}.json`,
  )
  let fixture
  try {
    spawnRecorder()
    fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=debounce-recent",
      stateRoot, directory, workspaceID: "ws-debounce-recent", sessionID,
      messages: [first, last], idleCooldownMs: COOLDOWN_MS,
      // Criterion 4: the deployed default, stated explicitly rather than inherited from
      // the fixture's 0.
      extraOptions: { dropRecentTurns: DEPLOYED_DROP_RECENT_TURNS },
    })
    fixture.feed.push(idleEvent(sessionID, directory, "ws-debounce-recent"))
    const journalled = await waitFor(async () => {
      try {
        return (await readFile(journalFile, "utf8")).includes(lastText)
      } catch {
        return false
      }
    }, POLL_MS / 10, 10)
    assert.equal(journalled, true,
      `criterion: with the deployed dropRecentTurns=${DEPLOYED_DROP_RECENT_TURNS}, the debounce persist must write the session's LAST turn to the on-disk journal before the cooldown elapses (looked for ${journalFile})`)
    // ~400ms into a 1500ms cooldown, with the poll window itself closed a full second
    // early, so zero spawns is a real "written without capturing" rather than a race the
    // cooldown flush happened to lose.
    assert.equal(compactHookCalls(fixture.spawned), 0,
      "criterion: includeRecent on the debounce persist must not send anything to kin — journalling must stay a write-only step")
  } finally {
    try {
      await fixture?.cleanup()
    } catch {}
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// Criterion 3. Regression this catches: needsFlush (index.js:289-291) counts ANY pending
// chunk with nextAttemptAt <= now as due. The debounce persist writes every new turn as a
// pending chunk with nextAttemptAt 0 (index.js:424), so once that write lands the fallback
// is always true and the minCaptureChars size gate has no effect at all whenever the
// cooldown is on. That is live: minCaptureChars defaults to 6000 and the deployed config
// does not override it.
//
// Red today: the cooldown fire finds the gate forced open by the debounce's own
// never-attempted chunk and spawns kin for content far below the deployed threshold.
// Green with the fix: the fallback counts a pending chunk as due only when attempts > 0,
// so the freshly persisted chunk does not open the gate and the size check closes it.
//
// The premise matters: the debounce persist must actually have written the turn first,
// otherwise this would pass for the wrong reason (an empty journal also keeps the gate
// closed). Both halves are asserted below.
test("a short idle session stays under the deployed minCaptureChars gate", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-gate-short-state-"))
  const directory = join(root, "gate-short-proj")
  const sessionID = "gate-short-session"
  const message = userMessage("u1", "a short prompt well under the size gate")
  const serialized = serializeMessage(message)
  // Long enough that the debounce persist's write lands well inside it: the premise poll
  // below must observe the persist's write, not the cooldown flush's, or the gate would be
  // checked against a journal the flush had already processed.
  const COOLDOWN_MS = 1_500
  // Poll budget for the debounce persist's write: 40 attempts x 10ms = ~400ms, under a
  // third of the cooldown, so the premise is checked while the session is still debounced.
  const PERSIST_MS = 400
  // No-capture window after the cooldown elapses: 4x the cooldown, so the fire and any
  // re-arm both land inside it and the recorder is read after them rather than from a
  // snapshot. Total wall clock stays around 7.5s, far under the per-test budget.
  const NO_CAPTURE_MS = 4 * COOLDOWN_MS
  const store = createJournalStore(stateRoot, directory)
  const journalFile = join(store.dir, `${createHash("sha256").update(sessionID).digest("hex")}.json`)
  let fixture
  try {
    spawnRecorder()
    fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=gate-short",
      stateRoot, directory, workspaceID: "ws-gate-short", sessionID,
      messages: [message], idleCooldownMs: COOLDOWN_MS,
      // Criterion 4: the deployed default, not the fixture's 0.
      extraOptions: { minCaptureChars: DEPLOYED_MIN_CAPTURE_CHARS },
    })
    fixture.feed.push(idleEvent(sessionID, directory, "ws-gate-short"))
    // Premise: the debounce persist has written this turn, so the journal holds a pending
    // chunk with nextAttemptAt 0 and attempts 0 — the exact state that opens today's gate.
    const persisted = await waitFor(async () => {
      try {
        return (await readFile(journalFile, "utf8")).includes(serialized)
      } catch {
        return false
      }
    }, PERSIST_MS / 10, 10)
    assert.equal(persisted, true,
      `premise: the debounce persist must have written the short turn to ${journalFile}, or the gate is closed for the wrong reason`)
    const seeded = await store.read(sessionID)
    const chunk = seeded.messages.flatMap((item) => item.chunks)[0]
    assert.equal(chunk?.state, "pending",
      "premise: the persisted chunk must still be pending when the cooldown fire reads it")
    assert.equal(chunk?.attempts, 0,
      "premise: the persisted chunk must never have been attempted — that is the state the fallback must not treat as due")
    assert.ok(serialized.length < DEPLOYED_MIN_CAPTURE_CHARS,
      `premise: the turn is ${serialized.length} chars, so it is not below the deployed minCaptureChars=${DEPLOYED_MIN_CAPTURE_CHARS}`)
    // Cross the cooldown with margin, so the fire and any re-arm both happen inside this
    // window and the recorder is read after them, not snapshotted before.
    await sleep(COOLDOWN_MS + NO_CAPTURE_MS)
    assert.equal(compactHookCalls(fixture.spawned), 0,
      `criterion: a session below the deployed minCaptureChars=${DEPLOYED_MIN_CAPTURE_CHARS} must not be captured at the cooldown fire — the needsFlush fallback may not count a never-attempted pending chunk as due (spawned=${fixture.spawned.map(({ args }) => args.join(" ")).join(" | ")})`)
  } finally {
    try {
      await fixture?.cleanup()
    } catch {}
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// Criterion 3's keep-property, and the guard that keeps the test above honest. A plugin
// that simply never captured anything would satisfy "a short session is not captured";
// this pins the other half, that content ABOVE the deployed threshold still is.
//
// Green today and green after the fix — that is its job. It is the falsifier for an
// over-tightened gate: the code change that turns it red is a needsFlush fallback or size
// check that closes the gate for content past minCaptureChars.
test("a session past the deployed minCaptureChars is still captured at the cooldown fire", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-gate-long-state-"))
  const directory = join(root, "gate-long-proj")
  const sessionID = "gate-long-session"
  // Representative payload, comfortably past the deployed 6000-char threshold.
  const message = userMessage("u1", "long prompt payload ".repeat(500))
  const serialized = serializeMessage(message)
  const COOLDOWN_MS = 200
  // 400 attempts x 10ms = ~4s, ~20x the cooldown, so a capture that arrives after a
  // re-arm is still counted.
  const CAPTURE_ATTEMPTS = 400
  let fixture
  try {
    spawnRecorder()
    fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=gate-long",
      stateRoot, directory, workspaceID: "ws-gate-long", sessionID,
      messages: [message], idleCooldownMs: COOLDOWN_MS,
      extraOptions: { minCaptureChars: DEPLOYED_MIN_CAPTURE_CHARS },
    })
    assert.ok(serialized.length > DEPLOYED_MIN_CAPTURE_CHARS,
      `premise: the turn is ${serialized.length} chars, so it is not above the deployed minCaptureChars=${DEPLOYED_MIN_CAPTURE_CHARS}`)
    fixture.feed.push(idleEvent(sessionID, directory, "ws-gate-long"))
    const captured = await waitFor(
      async () => fixture.spawned.some(({ args, input }) =>
        args.includes("compact-hook") && typeof input === "string" && input.includes("long prompt payload")),
      CAPTURE_ATTEMPTS, 10)
    assert.equal(captured, true,
      `criterion: content above the deployed minCaptureChars=${DEPLOYED_MIN_CAPTURE_CHARS} must still be captured once the machine has been quiet for the cooldown (spawned=${fixture.spawned.map(({ args }) => args.join(" ")).join(" | ")})`)
  } finally {
    // The capture above is real, so the flush must settle before the spawn seam is
    // restored: a kin child still running when the next test installs its recorder lands
    // in that test's count.
    try {
      await waitForDrain(createJournalStore(stateRoot, directory), sessionID, "the gate-long cooldown flush")
    } catch {}
    try {
      await fixture?.cleanup()
    } catch {}
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// Criterion 3's other keep-property (and the "retry of chunks in backoff still fires when
// their backoff expires" keep-property): the fallback must still count a chunk that HAS
// been attempted and whose backoff has expired. Green today and green after the fix; the
// falsifier is an over-tightened fallback that drops attempts >= 1 chunks too, which would
// strand every failed capture in backoff forever.
//
// The seed is the state a real failure leaves behind: attempts 1, state pending,
// nextAttemptAt in the past. It is deliberately NOT in the session's live context — that
// is what makes this a needsFlush-fallback test rather than a size-gate test: the delta is
// zero, so the size check cannot open the gate and the only thing that can is the
// fallback. The text is also below the deployed threshold, so a capture here can only come
// from the retry path.
test("a chunk whose backoff expired is still retried through the gate", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-gate-retry-state-"))
  const directory = join(root, "gate-retry-proj")
  const sessionID = "gate-retry-session"
  const backoff = userMessage("u-backoff", "content whose first attempt failed")
  const backoffText = serializeMessage(backoff)
  const live = userMessage("u-live", "a short new turn that does not open the size gate")
  const liveText = serializeMessage(live)
  const COOLDOWN_MS = 200
  // ~1s past the cooldown: the retry is what has to open the gate, so give the fire and
  // any re-arm room, while staying far under the per-test budget.
  const CAPTURE_ATTEMPTS = 200
  const store = createJournalStore(stateRoot, directory)
  // The startup sweep (index.js:810 -> sweepOnce) runs against this very file the moment
  // the plugin is set up, before any event is fed, and its only filter is the FILE mtime
  // against sweepStaleMs. The file is written fresh and sweepStaleMs is pinned far above
  // "now", so the sweep treats the journal as fresh and leaves the seeded chunk alone —
  // otherwise the sweep's own capture would consume it and the retry would have nothing
  // left to prove. The neighbouring tail-fail test at tests:3424 backdates for the
  // opposite goal.
  let fixture
  try {
    // Seeded BEFORE the fixture is built, so the plugin's first read of this journal is
    // the seeded state.
    await seedJournal(store, sessionID, [{
      key: messageKey(backoff, backoffText), id: "u-backoff", source: backoffText, topic: "gate retry",
      chunks: [{
        body: backoffText, state: "pending", attempts: 1,
        // Backoff already expired: this chunk is due on the next flush.
        nextAttemptAt: Date.now() - 1_000,
        // Born now, so abandonChunks (abandonAfterMs default) leaves it pending.
        firstSeenAt: Date.now(),
      }],
    }])
    const journalFile = join(store.dir, `${createHash("sha256").update(sessionID).digest("hex")}.json`)
    // Rewritten to the current time so the sweep's staleness comparison cannot see a
    // millisecond of age on it.
    const fresh = new Date()
    await utimes(journalFile, fresh, fresh)
    assert.ok(backoffText.length < DEPLOYED_MIN_CAPTURE_CHARS,
      `premise: the backed-off chunk is ${backoffText.length} chars, so it is not below the deployed minCaptureChars=${DEPLOYED_MIN_CAPTURE_CHARS}`)
    spawnRecorder()
    fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=gate-retry",
      stateRoot, directory, workspaceID: "ws-gate-retry", sessionID,
      // The live context holds only the short new turn: the seeded chunk is not part of
      // the delta, so only the needsFlush fallback can open the gate.
      messages: [live], idleCooldownMs: COOLDOWN_MS,
      extraOptions: {
        minCaptureChars: DEPLOYED_MIN_CAPTURE_CHARS,
        // Pins the sweep's staleness window far above the file's age (it was just written),
        // so the startup sweep skips this journal instead of capturing the seeded chunk.
        sweepStaleMs: 3_600_000,
      },
    })
    // Premise, computed here rather than read from the plugin: under the required shape
    // (a pending chunk counts as due only when attempts > 0) this journal still opens the
    // gate, because the seeded chunk has attempts 1. Today's needsFlush also returns true
    // here, so this assertion is green either way; its job is to catch a bad seed, which
    // would make the capture assertion below unachievable for an unrelated reason.
    assert.equal(needsFlush([live], await store.read(sessionID), { minCaptureChars: DEPLOYED_MIN_CAPTURE_CHARS }), true,
      "premise: a journal holding an expired-backoff chunk must open the gate under the required shape, or this test proves nothing")
    assert.equal(liveText.length < DEPLOYED_MIN_CAPTURE_CHARS, true,
      `premise: the live turn is ${liveText.length} chars, so it is not short enough for the size gate to stay closed`)
    fixture.feed.push(idleEvent(sessionID, directory, "ws-gate-retry"))
    const retried = await waitFor(
      async () => fixture.spawned.some(({ args, input }) =>
        args.includes("compact-hook") && typeof input === "string" && input.includes("content whose first attempt failed")),
      CAPTURE_ATTEMPTS, 5)
    assert.equal(retried, true,
      `criterion: a pending chunk with attempts >= 1 whose nextAttemptAt has passed must still be retried at the cooldown fire, below minCaptureChars (spawned=${fixture.spawned.map(({ args }) => args.join(" ")).join(" | ")})`)
  } finally {
    // Settle the real capture before the spawn seam is restored, and guard every step so
    // a throw above cannot strand the module-scope kinChain for later tests.
    try {
      await waitForDrain(store, sessionID, "the gate-retry cooldown flush")
    } catch {}
    try {
      await fixture?.cleanup()
    } catch {}
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// Criterion J. Regression this catches: markCaptured (index.js:618-633) marks EVERY journal
// item whose key is in the current window `captured: true`, with no check on whether that
// item's chunks were ever sent. needsFlush (index.js:280-282) then treats a `captured` item
// as already handled. Since the debounce persist landed, each turn is written to the journal
// as soon as it finishes, so a window that closes with the gate still shut marks its turns
// handled and the NEXT window counts only its own text. A session sending many small turns
// can never reach the deployed minCaptureChars in any single window: its chunks sit pending
// until one window alone crosses the limit, the session is deleted, or a restart lets the
// startup sweep pick them up. Nothing is lost; capture is badly delayed for exactly the
// light-use sessions the gate exists to group.
//
// Event sequence: idle event with a ~3500-char turn -> cooldown elapses -> assert no capture
// -> context now returns BOTH turns -> idle event -> cooldown elapses -> one capture that
// carries both turns' text.
//
// Red today: at the second fire, needsFlush's `existing` set holds window 1's key because
// markCaptured stamped it, so `added` is window 2's ~3500 chars alone, the gate stays shut,
// and no compact-hook spawn ever happens. Green with the fix: markCaptured skips an item
// that still holds a pending chunk with attempts === 0, so window 1 stays unhandled and the
// two windows sum past 6000.
//
// The falsifier is restoring the unconditional `item.captured = true`: window 1's item is
// marked again and the second fire goes back to counting one window. The first-window
// no-capture assertion is what rules out the vacuous pass where the gate is simply always
// open — without it, a plugin that captured window 1 immediately would also satisfy the
// spawn assertion below.
test("two idle windows below the deployed minCaptureChars combine into one capture", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-gate-combine-state-"))
  const directory = join(root, "gate-combine-proj")
  const sessionID = "gate-combine-session"
  // Two representative light-use turns. Each is comfortably under the deployed 6000 on its
  // own and the pair is comfortably over it, which is the whole point of the criterion.
  const first = userMessage("u-window-1", "first light-use turn payload ".repeat(120))
  const second = userMessage("u-window-2", "second light-use turn payload ".repeat(120))
  const firstText = serializeMessage(first)
  const secondText = serializeMessage(second)
  const COOLDOWN_MS = 200
  // ~4s at 400 attempts x 10ms: ~20x the cooldown, so the fire and any re-arm both land
  // inside the window and the recorder is read after them rather than snapshotted.
  const CAPTURE_ATTEMPTS = 400
  const store = createJournalStore(stateRoot, directory)
  const journalFile = join(store.dir, `${createHash("sha256").update(sessionID).digest("hex")}.json`)
  // Mutable context seam: the fixture serves whatever this array holds, so window 2 is a
  // real second turn rather than a re-feed of the first.
  let context = [first]
  let fixture
  try {
    spawnRecorder()
    fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=gate-combine",
      stateRoot, directory, workspaceID: "ws-gate-combine", sessionID,
      messages: context, idleCooldownMs: COOLDOWN_MS,
      // Criterion: the deployed gate, not the fixture's 0. dropRecentTurns stays at the
      // fixture's 0 so both turns are candidates; the criterion is about the size gate.
      extraOptions: { minCaptureChars: DEPLOYED_MIN_CAPTURE_CHARS },
    })
    fixture.ctx.session.context = async ({ sessionID: requested }) => {
      if (requested !== sessionID) throw new Error(`unexpected context read for ${requested}`)
      return context
    }
    assert.ok(firstText.length < DEPLOYED_MIN_CAPTURE_CHARS,
      `premise: window 1 is ${firstText.length} chars, so it is not below the deployed minCaptureChars=${DEPLOYED_MIN_CAPTURE_CHARS}`)
    assert.ok(secondText.length < DEPLOYED_MIN_CAPTURE_CHARS,
      `premise: window 2 is ${secondText.length} chars, so it is not below the deployed minCaptureChars=${DEPLOYED_MIN_CAPTURE_CHARS}`)
    assert.ok(firstText.length + secondText.length >= DEPLOYED_MIN_CAPTURE_CHARS,
      `premise: the two windows together are ${firstText.length + secondText.length} chars, so they do not cross the deployed minCaptureChars=${DEPLOYED_MIN_CAPTURE_CHARS}`)

    // --- window 1 ---
    fixture.feed.push(idleEvent(sessionID, directory, "ws-gate-combine"))
    // Premise: the debounce persist writes window 1 as a pending, never-attempted chunk.
    // That is the exact state markCaptured must not treat as handled, and it is also what
    // keeps the no-capture assertion below from passing on an empty journal.
    const persisted = await waitFor(async () => {
      try {
        return (await readFile(journalFile, "utf8")).includes(firstText)
      } catch {
        return false
      }
    }, 40, 10)
    assert.equal(persisted, true,
      `premise: the debounce persist must have written window 1 to ${journalFile}, or window 1 is absent for the wrong reason`)
    const windowOne = await store.read(sessionID)
    const windowOneItem = windowOne.messages.find((item) => item.id === "u-window-1")
    assert.ok(windowOneItem, `premise: window 1's turn must be a journal item (ids=${windowOne.messages.map((item) => item.id).join(",")})`)
    assert.ok(windowOneItem.chunks.every((chunk) => chunk.state === "pending" && chunk.attempts === 0),
      `premise: window 1's chunks must still be pending and never attempted, which is the state markCaptured must not treat as handled (states=${windowOneItem.chunks.map((chunk) => `${chunk.state}/${chunk.attempts}`).join(",")})`)

    // Cross the cooldown with margin so the fire and any re-arm both happen inside this
    // window, then read the recorder: one window alone must not open the deployed gate.
    await sleep(6 * COOLDOWN_MS)
    assert.equal(compactHookCalls(fixture.spawned), 0,
      `criterion: a single window below the deployed minCaptureChars=${DEPLOYED_MIN_CAPTURE_CHARS} must not be captured at the cooldown fire (spawned=${fixture.spawned.map(({ args }) => args.join(" ")).join(" | ")})`)

    // --- window 2 ---
    context = [first, second]
    fixture.feed.push(idleEvent(sessionID, directory, "ws-gate-combine"))
    const combined = await waitFor(
      async () => fixture.spawned.some(({ args, input }) =>
        args.includes("compact-hook") && typeof input === "string" &&
        input.includes("first light-use turn payload") && input.includes("second light-use turn payload")),
      CAPTURE_ATTEMPTS, 10)
    assert.equal(combined, true,
      `criterion: two windows that together cross the deployed minCaptureChars=${DEPLOYED_MIN_CAPTURE_CHARS} must be captured once the second window closes — window 1's never-attempted pending chunks may not be marked handled (spawned=${fixture.spawned.map(({ args }) => args.join(" ")).join(" | ")})`)
  } finally {
    // The second capture is real, so the flush must settle before the spawn seam is
    // restored, and every step is guarded so a throw above cannot strand the module-scope
    // kinChain for later tests.
    try {
      await waitForDrain(store, sessionID, "the gate-combine cooldown flush")
    } catch {}
    try {
      await fixture?.cleanup()
    } catch {}
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// Criterion K. Regression this catches: the session.deleted branch (index.js:786-824) never
// calls endRunningTurn, while session.execution.started (index.js:825-833) adds the session
// to the running-turn set. refreshRunningTurnHeartbeat (index.js:697-708) rewrites the shared
// .last-idle heartbeat on a timer for every entry in that set, so a deleted session keeps the
// whole machine's cooldown re-armed until its entry ages past runningTurnMaxMs — the deployed
// default is one hour.
//
// Observable: the shared heartbeat file's VALUE, not a compact-hook spawn.
//
// An earlier version of this test waited for a compact-hook spawn after the delete. That is
// satisfied by the delete path itself: the session.deleted branch runs its own tail capture
// (index.js:820-838), which produces exactly such a spawn whether or not the running-turn set
// was released. Tightening the timing cannot fix that — the observable was wrong, so the test
// was green for a reason unrelated to the fix.
//
// Event sequence: one session.execution.started -> read the heartbeat, wait ~4 refresh
// intervals, read again and require it ADVANCED (premise: the running-turn refresh is active)
// -> session.deleted for the SAME session -> wait ~20 refresh intervals and require the value
// UNCHANGED (criterion).
//
// The refresh interval is max(50, floor(idleCooldownMs / 4)) (index.js:735), so with the
// 200ms cooldown used here it is 50ms. touchIdleHeartbeat (index.js:593-600) is the only
// writer of this file and it runs only from the running-turn timer, from
// session.execution.started, and from the idle-event branch (index.js:867) — none of which
// this test triggers after the started event. So a frozen value means the timer stopped, and
// the only thing that stops it is runningTurns emptying (index.js:723-725 / 737-741).
//
// The falsifier is deleting the endRunningTurn call from the session.deleted branch
// (index.js:819). The entry then survives, the timer keeps rewriting the heartbeat, and the
// post-delete value advances.
//
// runningTurnMaxMs is NOT overridden: the deployed 3600000 default applies, so the staleness
// drop in refreshRunningTurnHeartbeat (index.js:719-722) cannot fire within any plausible test
// runtime. Passing a small cap here made the test green for the wrong reason — the entry aged
// past the cap on its own, the heartbeat stopped being rewritten, and the post-delete value
// froze without the delete ever releasing the running set.
test("a session deleted while running is dropped from the running-turn set", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-delete-running-state-"))
  const directory = join(root, "delete-running-proj")
  const sessionID = "delete-running-session"
  const message = userMessage("u1", "a turn whose session is deleted mid-flight")
  const COOLDOWN_MS = 200
  // index.js:735. With COOLDOWN_MS 200 this is 50ms, so the premise window is ~4 intervals and
  // the criterion window ~20. Both are multiples of the thing observed, so they stay correct if
  // the cooldown changes.
  const REFRESH_MS = Math.max(50, Math.floor(COOLDOWN_MS / 4))
  // Named in both failure messages so a red run says which file it looked at.
  const idleFile = heartbeatFile(stateRoot)
  const readHeartbeat = async () => {
    try {
      return Number(await readFile(idleFile, "utf8"))
    } catch {
      return null
    }
  }
  let fixture
  try {
    spawnRecorder()
    fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=delete-running",
      stateRoot, directory, workspaceID: "ws-delete-running", sessionID,
      messages: [message], idleCooldownMs: COOLDOWN_MS,
    })
    // The turn begins, the way OpenCode sends it: one event. Nothing after this point writes
    // the heartbeat except the running-turn timer, so the value is a direct read of that timer.
    fixture.feed.push({
      type: "session.execution.started", data: { sessionID },
      location: { directory, workspaceID: "ws-delete-running" },
    })
    // Premise: the running-turn refresh really is rewriting the heartbeat. Without it the
    // criterion could pass because the timer never ran at all.
    //
    // The write is fire-and-forget (startRunningTurn does `void touchIdleHeartbeat()`,
    // index.js:825-833) and costs mkdir + writeFile + rename, so a single immediate read races
    // it and loses. Poll for the file to appear with a finite value; 400 attempts at the
    // default 5ms/attempt is ~2s, orders of magnitude past the write.
    let before = await readHeartbeat()
    const written = await waitFor(async () => {
      before = await readHeartbeat()
      return Number.isFinite(before)
    }, 400)
    assert.equal(written, true,
      `premise: session.execution.started must write the heartbeat value (read ${before} from ${idleFile})`)
    await sleep(4 * REFRESH_MS + 20)
    const running = await readHeartbeat()
    assert.equal(Number.isFinite(running) && running > before, true,
      `premise: the running-turn refresh must keep advancing the heartbeat while a turn is running (advanced ${before} -> ${running}, looked at ${idleFile}, interval=${REFRESH_MS}ms)`)
    // The session is deleted while that turn is still held running. No turn-end event ever
    // arrives — the delete is the only thing that can release the entry.
    fixture.feed.push({
      type: "session.deleted", data: { sessionID },
      location: { directory, workspaceID: "ws-delete-running" },
    })
    // Let the delete handler reach the running-set release and run its own drain before
    // judging the timer.
    await sleep(100)
    // Criterion: 20 intervals is 100 cooldowns, so a still-running timer would advance the
    // value many times over. Asserted on the file's contents, not its mtime: the value is what
    // idleQuietThenFlush (index.js:690-692) actually reads.
    await sleep(20 * REFRESH_MS)
    const after = await readHeartbeat()
    assert.equal(after, running,
      `criterion: session.deleted must drop the session from the running-turn set so the heartbeat stops being refreshed and the machine is not held busy for runningTurnMaxMs (heartbeat kept advancing: ${running} -> ${after}, looked at ${idleFile}, cooldown=${COOLDOWN_MS}ms, runningTurnMaxMs=${options.runningTurnMaxMs ?? "default 3600000"})`)
  } finally {
    // The delete's tail capture is real, so settle the module-scope kinChain before the spawn
    // seam is restored.
    try {
      await waitForDrain(createJournalStore(stateRoot, directory), sessionID, "the delete-running tail capture")
    } catch {}
    try {
      await fixture?.cleanup()
    } catch {}
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// --- prime non-delivery logging (ACCEPTANCE.md criteria 1 and 2) ---------------------
// Shared fixture for the `context` hook's prime path. Every other test in this file
// passes prime: false, so these are the first tests to exercise it.
//
// Scope note (amended criterion 1, 2026-12-15): only the timeout and non-zero-exit
// paths are non-delivery paths. Lock contention is NOT one — withBoundedKinLock
// (index.js:110) falls back to task() when the lock is unacquired, so prime runs
// unlocked and succeeds. That is the ratified best-effort semantics for read-only
// interactive calls; no test here holds the lock, and none may tighten it.
//
// The prime spawn is read-only: run() passes stdin: "ignore" (index.js:511), so the
// recorder must decode stdin only when it is a Uint8Array — decoding the string
// "ignore" throws.
const primeFixture = async ({
  moduleUrl, stateRoot, directory, workspaceID, spawn,
}) => {
  const mod = await import(moduleUrl)
  const spawned = []
  const hooks = new Map()
  // Installs its own fake Bun (the file's spawn seam is process-global) and leaves it
  // installed: every test here replaces it, and the suite's final cleanup deletes it.
  globalThis.Bun = {
    spawn(args, spawnOptions) {
      spawned.push({ args, cwd: spawnOptions?.cwd, input:
        spawnOptions?.stdin instanceof Uint8Array ? new TextDecoder().decode(spawnOptions.stdin) : null })
      return spawn(args)
    },
  }
  const ctx = {
    options: {
      ...options,
      // prime stays enabled (the default) — these tests are the prime path itself.
      prime: true,
      minCaptureChars: 0,
      dropRecentTurns: 0,
      chunkTimeoutMs: 5000,
      compactChunkTimeoutMs: 1000,
      // Both waits are the ones the prime call uses (index.js:696-699). The defaults
      // (5000 / 20000) would outlast the test-timeout budget on the timeout and
      // lock-contention paths.
      primeTimeoutMs: 100,
      interactiveLockWaitMs: 250,
      stateRoot,
    },
    location: { directory, workspaceID, project: { directory } },
    session: {
      async context() { return [] },
      async hook(name, callback) { hooks.set(name, callback) },
    },
    event: { subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }) },
  }
  const cleanup = await mod.default.setup(ctx)
  return { mod, ctx, spawned, hooks, cleanup }
}

// Captures the plugin's log output. The warning convention in this plugin is
// console.warn(`${stamp()} <message>`) — a single pre-stamped string, as at the
// capture-skip analogue index.js:451 and the prime line index.js:706. console.error is
// hooked into the same buffer for robustness (the plugin still uses it for sweep and
// idle-flush notes), but it records one line per call, so a single emission can never be
// counted twice.
const captureStderr = async (run) => {
  const lines = []
  const record = (...args) => lines.push(args.map(String).join(" "))
  const oldWarn = console.warn
  const oldError = console.error
  console.warn = record
  console.error = record
  try {
    await run(lines)
  } finally {
    console.warn = oldWarn
    console.error = oldError
  }
  return lines
}

const STAMP_PREFIX = /^\[kindex\] \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /

// Criterion 1, path "failure from a timeout". Regression this catches: the `context`
// hook has no else branch for a non-success prime result (index.js:701-702), so a
// `kin prime` that hits primeTimeoutMs returns { status: "failure", error: "timed out" }
// and the session silently proceeds with no Kindex context and no log line. Red if the
// warning is absent, names no session, omits the "timed out" outcome, or does not lead
// with the `${stamp()}` prefix.
test("logs one warning when the session prime times out", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-prime-timeout-state-"))
  const directory = join(root, "prime-timeout-proj")
  const sessionID = "prime-timeout-session"
  let settleExit
  let cleanup
  try {
    const fixture = await primeFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=prime-timeout",
      stateRoot, directory, workspaceID: "ws-prime-timeout",
      spawn: () => ({
        // exited never settles on its own: only the plugin's kill timer ends the
        // child, which is what produces status "failure" with error "timed out".
        stdout: readableStream(""),
        stderr: readableStream(""),
        exited: new Promise((resolve) => { settleExit = resolve }),
        kill() { settleExit(137) },
      }),
    })
    cleanup = fixture.cleanup
    const event = { sessionID, system: [] }
    const lines = await captureStderr(async () => {
      await fixture.hooks.get("context")(event)
    })

    assert.ok(fixture.spawned.some(({ args }) => args.includes("prime")),
      `premise: the context hook must spawn kin prime (spawned=${fixture.spawned.map(({ args }) => args.join(" ")).join(" | ")})`)
    // Poll for the expected warning first (it lands asynchronously), then keep the
    // "exactly one" strength on the full session-naming set, not just on the match.
    const timedOutWarnings = await waitForLog(lines,
      /^(?=.*prime-timeout-session)(?=.*timed out).*$/, "criterion: a timed-out prime")
    const warnings = lines.filter((line) => line.includes(sessionID))
    assert.equal(warnings.length, 1,
      `criterion: a timed-out prime must write exactly one warning naming the session (stderr=${lines.join(" | ")})`)
    assert.equal(timedOutWarnings.length, 1,
      `criterion: a timed-out prime must write exactly one timed-out warning (stderr=${lines.join(" | ")})`)
    assert.match(warnings[0], STAMP_PREFIX,
      `criterion: the warning must follow the "${'${stamp()}'} <message>" convention (found ${warnings[0]})`)
    assert.match(warnings[0], /timed out/,
      `criterion: the warning must name the outcome "timed out" (found ${warnings[0]})`)
    assert.equal(event.system.length, 0,
      `criterion: a timed-out prime must push no context block (system=${JSON.stringify(event.system)})`)
  } finally {
    settleExit?.(137)
    await cleanup?.()
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// Criterion 1, path "failure from a non-zero exit". Regression this catches: the same
// missing else branch — `kin prime` exiting non-zero returns { status: "failure" } with
// the child's stderr as `error`, and today nothing is logged, so a broken or missing
// kin binary is invisible at session start. Red if the warning is absent, names no
// session, omits the outcome, or drops the stamp prefix.
test("logs one warning when the session prime exits non-zero", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-prime-exit-state-"))
  const directory = join(root, "prime-exit-proj")
  const sessionID = "prime-exit-session"
  let cleanup
  try {
    const fixture = await primeFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=prime-exit",
      stateRoot, directory, workspaceID: "ws-prime-exit",
      spawn: () => ({
        stdout: readableStream(""),
        stderr: readableStream("kin: graph unavailable"),
        exited: Promise.resolve(2),
        kill() {},
      }),
    })
    cleanup = fixture.cleanup
    const event = { sessionID, system: [] }
    const lines = await captureStderr(async () => {
      await fixture.hooks.get("context")(event)
    })

    assert.ok(fixture.spawned.some(({ args }) => args.includes("prime")),
      "premise: the context hook must spawn kin prime")
    // Poll for the expected warning first (it lands asynchronously), then keep the
    // "exactly one" strength on the full session-naming set, not just on the match.
    const failedWarnings = await waitForLog(lines,
      /^(?=.*prime-exit-session)(?=.*kin: graph unavailable).*$/, "criterion: a non-zero-exit prime")
    const warnings = lines.filter((line) => line.includes(sessionID))
    assert.equal(warnings.length, 1,
      `criterion: a non-zero-exit prime must write exactly one warning naming the session (stderr=${lines.join(" | ")})`)
    assert.equal(failedWarnings.length, 1,
      `criterion: a non-zero-exit prime must write exactly one failure warning (stderr=${lines.join(" | ")})`)
    assert.match(warnings[0], STAMP_PREFIX,
      `criterion: the warning must lead with "${'${stamp()}'}" (found ${warnings[0]})`)
    assert.match(warnings[0], /kin: graph unavailable/,
      `criterion: the warning must carry the failure outcome from the child (found ${warnings[0]})`)
    assert.equal(event.system.length, 0,
      `criterion: a failed prime must push no context block (system=${JSON.stringify(event.system)})`)
  } finally {
    await cleanup?.()
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// Criterion 2 (keep-property). Regression this catches: a warning added on the success
// path too, or a prime that stops pushing its stdout, or one that re-primes on every
// context event. GREEN before and after — it pins the unchanged successful behaviour.
// Regression this catches: any system text that differs between a normal turn and its
// compaction, which makes the model server reprocess the whole conversation.
test("compaction sends the same system prompt as the session's normal turns", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-prefix-state-"))
  const directory = join(root, "prefix-proj")
  const sessionID = "prefix-session"
  let cleanup
  try {
    const fixture = await primeFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=prefix",
      stateRoot, directory, workspaceID: "ws-prefix",
      spawn: (args) => ({
        stdout: readableStream(args.includes("prime") ? "# Kindex primed context" : "compaction-only memory"),
        stderr: readableStream(""),
        exited: Promise.resolve(0),
        kill() {},
      }),
    })
    cleanup = fixture.cleanup
    fixture.ctx.session.context = async () => [userMessage("u1", "keep the cache")]
    const memoryHooks = new Map()
    await memoryPlugin.setup({
      ...fixture.ctx,
      options: { stateRoot },
      session: { async hook(name, callback) { memoryHooks.set(name, callback) } },
    })
    const send = async (name) => {
      const event = { sessionID, system: [{ type: "text", text: "base" }], messages: [] }
      await fixture.hooks.get(name)(event)
      await memoryHooks.get(name)(event)
      return event
    }
    const turn = await send("context")
    const compaction = await send("compaction")
    assert.ok(turn.system.some((part) => part.text === "# Kindex primed context"))
    assert.deepEqual(compaction.system, turn.system)
    assert.ok(messageTexts(compaction).some((text) => text.includes("compaction-only memory")))
  } finally {
    await cleanup?.()
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

test("a successful prime pushes its block once and logs no warning", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-prime-success-state-"))
  const directory = join(root, "prime-success-proj")
  const sessionID = "prime-success-session"
  let cleanup
  try {
    const fixture = await primeFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=prime-success",
      stateRoot, directory, workspaceID: "ws-prime-success",
      spawn: () => ({
        stdout: readableStream("# Kindex primed context"),
        stderr: readableStream(""),
        exited: Promise.resolve(0),
        kill() {},
      }),
    })
    cleanup = fixture.cleanup
    const first = { sessionID, system: [] }
    const lines = await captureStderr(async () => {
      await fixture.hooks.get("context")(first)
      // Prime is once per session: a second context event for the same session must
      // reuse the cached result rather than spawn again.
      await fixture.hooks.get("context")({ sessionID, system: [] })
    })

    assert.equal(fixture.spawned.filter(({ args }) => args.includes("prime")).length, 1,
      `criterion: prime must run exactly once per session (spawned=${fixture.spawned.map(({ args }) => args.join(" ")).join(" | ")})`)
    assert.equal(first.system.length, 1,
      `criterion: a successful prime must push exactly one block (system=${JSON.stringify(first.system)})`)
    assert.equal(first.system[0].type, "text")
    assert.equal(first.system[0].text, "# Kindex primed context",
      "criterion: the pushed block must be the prime stdout verbatim")
    assert.equal(lines.filter((line) => line.includes(sessionID)).length, 0,
      `criterion: a successful prime must write no warning naming the session (stderr=${lines.join(" | ")})`)
  } finally {
    await cleanup?.()
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// --- empty persist and sweep no-ops (ACCEPTANCE.md criteria 1 and 2) ------------------
// Both new criteria are about work that must NOT happen, so each test below asserts on the
// forbidden artefact itself: the journal file on disk for criterion 1, the capture call and
// compact-hook spawn for criterion 2. Neither asserts on an internal flag.
//
// sweptLocations (index.js:80) is module scope, so sweepOnce runs once per process per
// location directory. Every test here uses its OWN project directory; sharing one would make
// the second test's sweep a silent no-op and turn it green for the wrong reason.
//
// A test that writes a journal through store.write also poisons store.list for its own
// location: liveSessions (index.js:73) suppresses listing for every token THIS process has
// written, so the sweep would see nothing. Only seedJournal, which writes the file directly,
// leaves a journal visible to the sweep.

const existsOnDisk = async (file) => {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}

// Criterion 1. Regression this catches: persistIdleSession (index.js:641-651) calls
// flushJournal with persistOnly: true and flushJournal writes unconditionally
// (index.js:432), so a session whose context yields no capturable turns still gets a journal
// file — the 96-byte "messages": [] envelopes that now pile up and are swept on restart.
//
// Red today: the negative poll below finds the file present. Green with the fix: the persist
// skips the write when the build added no new message entries.
//
// The falsifier is restoring the unconditional store.write: any file for this session makes
// the assertion fail. The positive control (a session with real content DOES get a file)
// rules out the vacuous pass where the persist stopped writing for every session.
test("an idle session with nothing capturable creates no journal file", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-empty-persist-state-"))
  const directory = join(root, "empty-persist-proj")
  const sessionID = "empty-persist-session"
  // Comfortably longer than the negative-poll window, so the check runs while the session is
  // still debounced: inside that window the debounce persist is the only thing that can
  // create the file, not the cooldown flush. The fixture is disposed before the deadline.
  const COOLDOWN_MS = 1_500
  // ~400ms of wall clock, under a third of the cooldown — the same budget the sibling
  // debounce tests use for observing a persist's write land.
  const PERSIST_MS = 400
  const store = createJournalStore(stateRoot, directory)
  const journalFile = join(store.dir, `${createHash("sha256").update(sessionID).digest("hex")}.json`)
  let fixture
  try {
    spawnRecorder()
    // Deployed dropRecentTurns: 2, so this is production behaviour rather than the
    // fixture's 0. The context is empty, the case the criterion names: nothing serialises,
    // so the build adds no new message entries.
    fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=empty-persist",
      stateRoot, directory, workspaceID: "ws-empty-persist",
      sessionID, messages: [], idleCooldownMs: COOLDOWN_MS,
      extraOptions: { dropRecentTurns: DEPLOYED_DROP_RECENT_TURNS },
    })
    fixture.feed.push(idleEvent(sessionID, directory, "ws-empty-persist"))
    // Wait out the window in which a persist would have landed, then assert absence.
    await waitFor(async () => existsOnDisk(journalFile), PERSIST_MS / 10, 10)
    assert.equal(await existsOnDisk(journalFile), false,
      `criterion: an idle event for a session whose context yields no capturable turns must not create a journal file (found ${journalFile})`)
    assert.equal(compactHookCalls(fixture.spawned), 0,
      "criterion: the empty debounce persist must not capture")
    await fixture.cleanup()

    // Positive control: the SAME sessionID with real content, so the fixture's context seam
    // (which serves exactly one sessionID) really returns it. Same store, same code path.
    // Without this, the assertion above also passes when the persist writes nothing at all.
    const control = userMessage("u-control", "content the debounce persist must still journal")
    const controlFixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=empty-persist-control",
      stateRoot, directory, workspaceID: "ws-empty-persist", sessionID,
      messages: [control], idleCooldownMs: COOLDOWN_MS,
      extraOptions: { dropRecentTurns: DEPLOYED_DROP_RECENT_TURNS },
    })
    try {
      controlFixture.feed.push(idleEvent(sessionID, directory, "ws-empty-persist"))
      const journalled = await waitFor(async () => {
        try {
          return (await readFile(journalFile, "utf8")).includes(serializeMessage(control))
        } catch {
          return false
        }
      }, PERSIST_MS / 10, 10)
      assert.equal(journalled, true,
        `premise: the debounce persist must still write a session that HAS capturable content, or the empty-session assertion above passes for the wrong reason (looked for ${journalFile})`)
      assert.equal(compactHookCalls(controlFixture.spawned), 0,
        "criterion: the debounce persist stays a write-only step — no kin for the content session either")
    } finally {
      try {
        await controlFixture.cleanup()
      } catch {}
    }
  } finally {
    try {
      await fixture?.cleanup()
    } catch {}
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// Criterion 2. Regression this catches: sweepOnce (index.js:164-176) captures every journal
// it can list, so a journal whose chunks are all terminal — nothing pending, nothing
// inflight — is replayed on every restart and never leaves the list.
//
// Red today: the sweep calls capture for this session, which reads its context and spawns
// kin for the turn that context returns. Green with the fix: the sweep skips a journal with
// no pending and no inflight chunk, so no capture and no spawn ever happen for it.
//
// The falsifier is removing the terminal-state skip: the context read below is recorded, so
// a sweep that still captures fails even when the live context yields no chunk work.
test("the startup sweep skips a journal whose chunks are all terminal", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-sweep-terminal-state-"))
  const directory = join(root, "sweep-terminal-proj")
  const sessionID = "sweep-terminal-session"
  const store = createJournalStore(stateRoot, directory)
  // staged is terminal (TERMINAL_BODY_STATES, index.js:322) and is what a successful capture
  // leaves behind — exactly the journal that has nothing left to do.
  await seedJournal(store, sessionID, [{
    key: "sweep-terminal-1", id: "u-done", source: "already captured content",
    topic: "sweep terminal", captured: true,
    chunks: [{ state: "staged", attempts: 1, nextAttemptAt: 0, kinStaged: 1 }],
  }])
  // Fresh mtime: sweepStaleMs only sets includeRecent and never excludes a journal, so a
  // fresh file is swept today just like a stale one. Backdating it would test staleness
  // rather than chunk state.
  const file = join(store.dir, `${createHash("sha256").update(sessionID).digest("hex")}.json`)
  const fresh = new Date()
  await utimes(file, fresh, fresh)

  const feed = eventFeed()
  const spawned = spawnRecorder()
  const contextReads = []
  const ctx = {
    options: {
      ...options, prime: false, dropRecentTurns: DEPLOYED_DROP_RECENT_TURNS,
      chunkTimeoutMs: 5000, compactChunkTimeoutMs: 1000, stateRoot,
    },
    location: { directory, workspaceID: "ws-sweep-terminal", project: { directory } },
    session: {
      async context({ sessionID: requested }) {
        // Recording the read is what keeps this non-vacuous: a sweep that still calls
        // capture is caught even if the returned context happens to produce no kin call.
        contextReads.push(requested)
        if (requested !== sessionID) throw new Error(`unexpected context read for ${requested}`)
        return [userMessage("u-done", "content a skipped sweep must never read")]
      },
      async hook() {},
    },
    event: { subscribe: (opts) => feed.subscribe(opts) },
  }
  let cleanup
  try {
    cleanup = await (await import("../plugins/kindex-compaction/index.js?instance=sweep-terminal"))
      .default.setup(ctx)
    // Comfortably longer than the sweep's own work: one list plus one capture is a handful
    // of microtasks, so 300ms is orders of magnitude of slack.
    await sleep(300)
    assert.deepEqual(contextReads, [],
      `criterion: the startup sweep must not capture a journal whose chunks are all terminal — capture reads the session context (context reads=${contextReads.join(",")})`)
    assert.equal(compactHookCalls(spawned), 0,
      `criterion: the startup sweep must send nothing to kin for a journal with no pending and no inflight chunk (spawned=${spawned.map(({ args }) => args.join(" ")).join(" | ")})`)
    // And skipping must not delete: removal belongs to session.deleted and purgeJournal.
    assert.equal(await existsOnDisk(file), true,
      "criterion: skipping a terminal journal must not remove it")
  } finally {
    try {
      await cleanup?.()
    } catch {}
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// Criterion 2 keep-property. Regression this catches: a skip written as "only sweep journals
// with a chunk due right now", which would strand a journal whose single chunk is in backoff
// for good once the 50-item window moved past it.
//
// GREEN before and after: today the sweep captures every journal, so the chunk is attempted;
// under the required shape a pending chunk is swept whether or not it is due. The
// discriminating half (a pending chunk whose nextAttemptAt is still in the future) is
// asserted against the exported sweepOnce, where the capture seam is observable without
// waiting on a timer.
//
// The real-process half seeds an ALREADY-EXPIRED backoff, stated plainly: flushJournal
// compares nextAttemptAt against Date.now() (index.js:446), so an unexpired backoff would not
// be attempted by a real sweep today or after the fix — waiting it out would add wall clock
// without adding signal.
test("the startup sweep still drains a journal whose only chunk is in backoff", async () => {
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-sweep-backoff-state-"))
  // The probe's location. Deliberately NOT under `root`: the file's test.after rm -rf's root,
  // and a journal outside it survives for the next test run instead of being silently absent.
  const probeDirectory = await mkdtemp(join(tempRoot, "kindex-sweep-backoff-probe-"))
  const sessionID = "sweep-backoff-session"
  const body = "content whose first attempt failed and is waiting out its backoff"
  // The real-process location, under root so the suite's cleanup reclaims it. It is a
  // DIFFERENT directory from the probe's on purpose: sweptLocations (index.js:80) is module
  // scope and marks a location swept for the life of the process, so sharing one location
  // would let whichever half ran first silence the other's sweep. Two locations means neither
  // assertion depends on the other having swept, and no plugin-side reset is needed.
  //
  // liveSessions (index.js:73) makes store.list skip every token THIS process has written
  // through store.write, so each half seeds its journal with seedJournal (a plain writeFile to
  // the hashed path) and never through this process's store.write. Seeding through store.write
  // added the token to liveSessions, the sweep inside setup() never listed the journal, and the
  // real-process half could never observe a spawn.
  const runDirectory = join(root, "sweep-backoff-proj")
  const store = createJournalStore(stateRoot, runDirectory)
  const file = await seedJournal(store, sessionID, [{
    key: "sweep-backoff-1", id: "u-retry", source: body, topic: "sweep backoff",
    chunks: [{
      body, state: "pending", attempts: 1,
      // Expired: due on the next pass. Born now so abandonChunks leaves it pending.
      nextAttemptAt: Date.now() - 1_000, firstSeenAt: Date.now(),
    }],
  }])
  // Fresh mtime: sweepStaleMs only sets includeRecent and never excludes a journal, so a fresh
  // file is swept today just like a stale one.
  const fresh = new Date()
  await utimes(file, fresh, fresh)

  const spawned = spawnRecorder()
  // Discriminating half: this journal's only chunk is pending with its backoff a full hour
  // out — no Date.now() inside this test reaches it — yet the journal must still be handed to
  // capture. A skip written as "due chunks only" returns without calling capture and this
  // fails. Today it passes because the sweep captures everything.
  const futureSession = "sweep-backoff-future-session"
  const futureStore = createJournalStore(stateRoot, probeDirectory)
  const futureFile = await seedJournal(futureStore, futureSession, [{
    key: "sweep-backoff-future-1", id: "u-later", source: body, topic: "sweep backoff",
    chunks: [{
      body, state: "pending", attempts: 1,
      nextAttemptAt: Date.now() + 3_600_000, firstSeenAt: Date.now(),
    }],
  }])
  const futureFresh = new Date()
  await utimes(futureFile, futureFresh, futureFresh)
  const futureCalls = []
  // The sweep's own options: sweepStaleMs left at the deployed default, so includeRecent is
  // false for these fresh files — the same pass a restart makes.
  const futureCtx = {
    options: { ...options, stateRoot },
    location: { directory: probeDirectory, workspaceID: "ws-sweep-backoff-future", project: { directory: probeDirectory } },
    signal: { aborted: false },
    capture: async (captured, includeRecent) => { futureCalls.push({ captured, includeRecent }) },
  }
  let cleanup
  try {
    const probe = await sweepOnce({ ctx: futureCtx, store: futureStore })
    assert.equal(probe.swept, true, "premise: an unswept location must sweep")
    // Premise, stated as an observation rather than an assumption: the seed is actually
    // listable. A seed written through store.write is not (liveSessions), which is what made
    // this half pass vacuously before.
    assert.deepEqual(await futureStore.list().then((found) => found.map(({ sessionID: listed }) => listed)),
      [futureSession],
      `premise: the seeded journal must be visible to store.list (looked in ${futureStore.dir})`)
    assert.deepEqual(futureCalls, [{ captured: futureSession, includeRecent: false }],
      `criterion: a journal whose only chunk is pending in backoff must be swept whether or not that chunk is due (capture calls=${JSON.stringify(futureCalls)})`)
    const again = await sweepOnce({ ctx: futureCtx, store: futureStore })
    assert.equal(again.swept, false, "premise: sweepOnce must stay once per process per location")

    // Real-process half: the sweep runs from setup(), so the seeded expired-backoff chunk
    // must actually reach kin and settle. Its own location, so the probe's once-per-location
    // guard cannot silence it.
    //
    // Guard against the over-eager version of the fix — one that skips a journal because its
    // chunk is not due yet, or that deletes what it skips.
    const feed = eventFeed()
    const ctx = {
      options: {
        ...options, prime: false, dropRecentTurns: 0,
        chunkTimeoutMs: 5000, compactChunkTimeoutMs: 1000, stateRoot,
      },
      location: { directory: runDirectory, workspaceID: "ws-sweep-backoff-real", project: { directory: runDirectory } },
      session: {
        async context({ sessionID: requested }) {
          if (requested !== sessionID) throw new Error(`unexpected context read for ${requested}`)
          return []
        },
        async hook() {},
      },
      event: { subscribe: (opts) => feed.subscribe(opts) },
    }
    cleanup = await (await import("../plugins/kindex-compaction/index.js?instance=sweep-backoff-real"))
      .default.setup(ctx)
    // Premise, on the channel the sweep actually uses: the seeded journal is listable. This is
    // exactly what store.write-based seeding broke, and a vacuous sweep (nothing listed, so
    // nothing captured, so nothing spawned) cannot hide behind it.
    assert.deepEqual(await store.list().then((found) => found.map(({ sessionID: listed }) => listed)),
      [sessionID],
      `premise: the seeded journal must be visible to the sweep's store.list (looked in ${store.dir})`)
    // Asserted on a settled state, not merely "no longer pending": spawnCapture marks the
    // chunk inflight before it awaits the spawn, so inflight means "attempt started, not
    // finished" and must not count — otherwise waitFor returns before the recorder has the
    // entry. Same shape as waitForDrain: unsettled while inflight, or pending and due. The
    // terminal state here is unparseable (the fake's stdout does not match STAGED_LINE), but
    // any settled state proves the attempt completed whatever the fake's stdout shape.
    const drained = await waitFor(async () => {
      try {
        const journal = await store.read(sessionID)
        return journal.messages.some((item) => item.chunks.some((chunk) =>
          chunk.state !== "pending" && chunk.state !== "inflight"))
      } catch {
        return false
      }
    })
    assert.equal(drained, true,
      `criterion: the startup sweep must attempt a pending chunk whose backoff has expired (spawned=${spawned.map(({ args }) => args.join(" ")).join(" | ")})`)
    // Safe because spawnRecorder decodes a Uint8Array stdin to a string (or records null),
    // so the recorded input is never raw. Still requires the seeded chunk's own body in a
    // compact-hook payload — a spawn of a different chunk's body stays red.
    assert.equal(spawned.some(({ args, input }) =>
      args.includes("compact-hook") && typeof input === "string" && input.includes(body)), true,
    "criterion: the swept chunk's own body is what must be sent to kin")
    // Draining must not delete: removal belongs to session.deleted and purgeJournal. Read
    // the file directly — store.read returns an empty journal for a missing file, which would
    // make this pass vacuously.
    assert.equal(await existsOnDisk(file), true,
      "criterion: the sweep must not remove the journal it drained")
  } finally {
    try {
      await waitForDrain(store, sessionID, "the sweep-backoff flush")
    } catch {}
    try {
      await cleanup?.()
    } catch {}
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// ── capture cost: toolOutputChars wiring ──────────────────────────────────────
// Measured 2026-12-16: one kin compact-hook call costs 13-20s and that cost is FLAT
// against payload size (3400 chars 19.6s, 6800 16.2s, 13600 12.6s). Chunk COUNT is the
// only cost driver, so unbounded tool output is pure multiplied cost. toolOutputChars was
// declared in DEFAULTS and documented but never read, so every serializeMessage call site
// ran with toolCap = Infinity.

const toolMessage = (body) => ({
  id: "a-toolcap", type: "assistant", content: [
    { type: "text", text: "reading the log" },
    { type: "tool", name: "read", state: {
      status: "completed", input: { path: "/var/log/app.log" },
      content: [{ type: "text", text: body }],
    } },
  ],
})

test("toolOutputChars bounds the completed tool result that reaches a chunk", async () => {
  const store = createJournalStore(sharedStateHome, "/repo-toolcap-flush")
  const body = "TOOLBODY-".repeat(900)
  const handed = []
  await flushJournal({
    store, sessionID: "toolcap-flush-session", messages: [toolMessage(body)],
    options: { ...options, chunkChars: 20000, maxFlushChunks: 4, toolOutputChars: 400 },
    includeRecent: true,
    runKin: async (text) => { handed.push(text); return { status: "success", stdout: "staged" } },
  })
  assert.ok(handed.length > 0, "premise: the capture must reach kin")
  const sent = handed.join("\n")
  const line = sent.split("\n").find((item) => item.startsWith("[Tool result]:"))
  assert.ok(line, "the tool result must still be captured, only shorter")
  assert.equal(line.length, "[Tool result]:".length + 1 + 400,
    `the tool result body must be exactly toolOutputChars long, got ${line.length - 15}`)
  assert.equal(sent.includes(body), false, "the full tool output must not be sent to kin")
  // keep-properties: the cap applies to the result body and nothing else.
  assert.ok(sent.includes("[Assistant]: reading the log"), "assistant text must survive the cap")
  assert.ok(sent.includes("[Tool call]: read("), "the tool call and its input must survive the cap")
})

test("the size gate scores the capped tool result instead of tripping on tool noise", async () => {
  const body = "X".repeat(50000)
  const messages = [toolMessage(body)]
  const journal = { version: 1, messages: [] }
  const gate = { ...options, minCaptureChars: 6000 }
  // Premise: uncapped, this single message is 50k chars and trips the 6000-char gate.
  assert.equal(needsFlush(messages, journal, gate), true,
    "premise: without the cap one tool result trips the gate on tool noise alone")
  // Capped at 400 the same message is ~460 chars, well under the gate.
  assert.equal(needsFlush(messages, journal, { ...gate, toolOutputChars: 400 }), false,
    "a capped tool result must not trip the size gate")
})

test("the idle watermark still matches its own key when tool output is capped", async () => {
  // flushJournal stores messageKey(message, text) and markCaptured recomputes it to decide
  // what is already captured. If the two serialize with different caps the keys diverge and
  // the message is never marked captured: it keeps counting toward the gate and is re-sent
  // on every window, forever. Red if only one of the two sites honours toolOutputChars.
  const projectDirectory = join(root, "toolcap-wm-proj")
  const stateHome = await mkdtemp(join(tempRoot, "toolcap-wm-"))
  const body = "TOOLBODY-".repeat(900)
  const spawned = spawnRecorder("staged", 0)
  const ctx = {
    options: {
      ...options, chunkChars: 20000, maxFlushChunks: 4, toolOutputChars: 400,
      minCaptureChars: 0, dropRecentTurns: 0, prime: false, stateRoot: stateHome,
    },
    location: { directory: projectDirectory, workspaceID: "ws-toolcap", project: { directory: projectDirectory } },
    session: {
      async context() { return [toolMessage(body)] },
      async hook() {},
    },
    event: { subscribe: (opts) => feedWith("toolcap-wm-session", projectDirectory, "ws-toolcap") },
  }
  const oldError = console.error
  console.error = () => {}
  try {
    const cleanup = await (await import(compactionUrl("toolcap-idle-watermark"))).default.setup(ctx)
    const store = createJournalStore(stateHome, projectDirectory)
    assert.ok(await waitFor(async () => {
      const journal = await store.read("toolcap-wm-session")
      return journal.messages.length > 0 && journal.messages.every((item) => item.captured)
    }), "the watermark must mark the captured message; a divergent cap leaves it unmarked")
    await cleanup?.()
  } finally {
    console.error = oldError
    delete globalThis.Bun
    resetKinLockForTests()
  }
})

test("the deployed capture config pins the tool-output cap", async () => {
  // Guards one invariant: toolOutputChars is present and positive in the deployed entry.
  // The original defect was that the option was documented and listed in DEFAULTS but read
  // by nothing, so it was silently dead. Deleting the key here reproduces that from the other
  // direction: the cap stops applying in production while every behavioural test that
  // exercises it passes its own explicit option and stays green.
  //
  // Numeric thresholds on chunkChars and maxFlushChunks were removed. They pinned tuning
  // knobs, not invariants, and the knobs move: chunkChars 12000 was reverted to the plugin
  // default once measurement showed candidates staged per kin call saturate at 4-6 regardless
  // of input size, so packing more text into one call captures proportionally less of it.
  const config = JSON.parse(await readFile(new URL("../opencode.json", import.meta.url), "utf8"))
  const entry = config.plugin.find((item) => Array.isArray(item) && item[0] === "./plugins/kindex-compaction")
  assert.ok(entry, "premise: the kindex-compaction plugin entry must exist in opencode.json")
  const deployed = entry[1]
  assert.ok("toolOutputChars" in deployed && deployed.toolOutputChars > 0,
    `toolOutputChars must be present and positive in the deployed entry, got ` +
    `${JSON.stringify(deployed.toolOutputChars)}. An absent key means the tool-output cap ` +
    `silently stops applying in production while the unit tests that exercise the cap stay ` +
    `green, because they pass toolOutputChars themselves.`)
})

// ── yield between kin calls (ACCEPTANCE.md) ───────────────────────────────────
// One kin compact-hook child costs ~16s alone and ~27s under load, so a multi-chunk
// capture pass must be able to stop between calls once the machine gets busy. The
// gate may only ever act BETWEEN kin calls, and a deferral may not cost a chunk
// anything: no attempt, no backoff, no lost content.

// Deliberately NOT the shared `options` fixture: chunkChars is small enough that one
// message splits into several chunks, and maxChunks is the limit the idle path reads,
// so the pass has more due chunks than it is allowed to spend.
const YIELD_CHUNK_CHARS = 600
const YIELD_MAX_CHUNKS = 8
const yieldOptions = () => ({ ...options, chunkChars: YIELD_CHUNK_CHARS, maxChunks: YIELD_MAX_CHUNKS })
const yieldPayload = (tag) => `${tag} `.repeat(400)
const yieldChunks = (payload) => chunkText(serializeMessage(userMessage("u1", payload)),
  YIELD_CHUNK_CHARS - "session".length - 4)

test("A1 stops the pass between chunks when quietCheck reports the machine busy", async () => {
  // Regression this catches: flushJournal keeps its single pre-pass quiet check and runs
  // the whole limit back-to-back. Red if a quietCheck that resolves false returns without
  // deferred: true, reports failed: true (a deferral is not a capture failure), or keeps
  // calling runKin after the machine went busy.
  const store = createJournalStore(sharedStateHome, "/repo-yield-a1")
  const handed = []
  const result = await flushJournal({
    store, sessionID: "yield-a1-session", messages: [userMessage("u1", yieldPayload("yield-a1"))],
    options: yieldOptions(), includeRecent: false,
    runKin: async (text) => { handed.push(text); return { status: "success", stdout: "staged" } },
    quietCheck: async () => handed.length === 0,
  })
  assert.equal(result.deferred, true,
    `criterion A1: a busy machine mid-pass must report deferred: true (got ${JSON.stringify(result.deferred)})`)
  assert.equal(result.failed, false,
    "criterion A1: deferring must not be reported as a capture failure")
  assert.equal(handed.length, 1,
    `criterion A1: no kin call may start after quietCheck reports the machine busy (runKin calls=${handed.length})`)
  assert.ok(handed.length < yieldChunks(yieldPayload("yield-a1")).length,
    "premise: the fixture must leave due chunks the pass did not reach")
  // The gate must be consulted between calls, not just once before the pass: with no
  // quietCheck argument today, a first call would never happen either.
  assert.equal(result.attempted, 1,
    `criterion A1: the chunk whose call completed must count as attempted (attempted=${result.attempted})`)
})

test("A2 leaves every unstarted chunk untouched in the persisted journal", async () => {
  // Regression this catches: the deferral exiting through the failure path or after the
  // chunk was already marked inflight. An incremented attempts pushes the chunk into
  // exponential backoff (1000 * 2 ** attempts, capped at an hour) and silently delays
  // capture; a cleared nextAttemptAt or a written kinDurationMs/kinExit/kinStaged/
  // lastAttemptAt is the same attempt bookkeeping leaking onto a chunk that never ran.
  const store = createJournalStore(sharedStateHome, "/repo-yield-a2")
  const payload = yieldPayload("yield-a2")
  const seeded = [
    { body: "already attempted, waiting out its backoff", state: "pending", attempts: 2,
      nextAttemptAt: Date.now() + 3_600_000, firstSeenAt: Date.now() },
    { body: "due and quiet, gets its kin call", state: "pending", attempts: 1,
      nextAttemptAt: 0, firstSeenAt: Date.now() },
    { body: "due but never started", state: "pending", attempts: 3,
      nextAttemptAt: 0, firstSeenAt: Date.now() },
  ]
  await seedJournal(store, "yield-a2-session", [{
    key: "yield-a2-key", id: "u-yield-a2", source: "yield a2 backlog", topic: "yield a2",
    captured: false, chunks: seeded.map((chunk) => ({ ...chunk })),
  }])
  const handed = []
  const result = await flushJournal({
    store, sessionID: "yield-a2-session", messages: [], options: yieldOptions(), includeRecent: false,
    runKin: async (text) => { handed.push(text); return { status: "success", stdout: "staged" } },
    quietCheck: async () => handed.length === 0,
  })
  assert.equal(result.deferred, true, "premise: the pass must have deferred")
  assert.equal(handed.length, 1, "premise: exactly one kin call ran before the deferral")

  const persisted = (await store.read("yield-a2-session")).messages[0].chunks
  assert.equal(persisted.length, 3, "premise: the deferral must not drop journal entries")
  const untouched = persisted[2]
  assert.equal(untouched.state, "pending",
    `criterion A2: an unstarted chunk must stay pending (found ${untouched.state})`)
  assert.equal(untouched.attempts, 3,
    `criterion A2: an unstarted chunk must keep its attempts (found ${untouched.attempts}, expected 3)`)
  assert.equal(untouched.nextAttemptAt, 0,
    `criterion A2: an unstarted chunk must keep its nextAttemptAt (found ${untouched.nextAttemptAt})`)
  for (const field of ["kinDurationMs", "kinExit", "kinStaged", "lastAttemptAt"]) {
    assert.ok(!(field in untouched),
      `criterion A2: an unstarted chunk must gain no ${field} field (found ${JSON.stringify(untouched[field])})`)
  }
  // keep-property: the chunk that DID get its kin call keeps the attempt record it earned.
  assert.equal(persisted[1].attempts, 2,
    "keep-property: the chunk that completed its kin call must still record the attempt")
  // keep-property: a chunk in backoff is still not attempted, and the deferral must not
  // have spent its backoff window for it.
  assert.equal(persisted[0].attempts, 2,
    "keep-property: a chunk waiting out its backoff must not be attempted by a deferred pass")
})

test("A3 never interrupts an in-flight kin call and consults quietCheck only between calls", async () => {
  // Regression this catches: a gate that re-checks inside the kin child (or aborts the
  // spawn), so a 16s call already paid for is killed and its chunk is lost mid-capture.
  // Red if more than one runKin call happens for a true-then-false quietCheck, if the
  // first call is left unsettled (inflight in the persisted journal) when the pass
  // returns, or if any later due chunk is touched.
  const store = createJournalStore(sharedStateHome, "/repo-yield-a3")
  const payload = yieldPayload("yield-a3")
  // This test alone needs a limit below the fixture's chunk count: yieldPayload makes
  // exactly YIELD_MAX_CHUNKS chunks, so with the shared limit the pass would reach every
  // chunk on its own and the early stop would prove nothing about the gate. One local
  // constant feeds the premise guard and the loop bound so they cannot drift apart.
  const LIMIT = 4
  const handed = []
  const result = await flushJournal({
    store, sessionID: "yield-a3-session", messages: [userMessage("u1", payload)],
    options: { ...yieldOptions(), maxChunks: LIMIT }, includeRecent: false,
    runKin: async (text) => {
      handed.push(text)
      return { status: "success", stdout: "staged" }
    },
    quietCheck: async () => handed.length === 0,
  })
  assert.equal(handed.length, 1,
    `criterion A3: a quietCheck that goes busy after the first call must allow exactly one kin call (calls=${handed.length})`)
  assert.equal(result.deferred, true, "premise: the pass must report the deferral")
  assert.equal(result.attempted, 1,
    `criterion A3: the completed call must count as attempted (attempted=${result.attempted})`)

  const journal = (await store.read("yield-a3-session")).messages[0]
  assert.equal(journal.chunks[0].state, "staged",
    `criterion A3: the in-flight call must run to completion and settle its chunk (found ${journal.chunks[0].state})`)
  assert.ok(journal.chunks.length > LIMIT,
    `premise: the payload must leave due chunks beyond the pass's limit (chunks=${journal.chunks.length}, limit=${LIMIT})`)
  // Only the chunks the limit alone would have reached are in scope: a chunk the limit
  // excludes is untouched with or without the gate, so asserting on it proves nothing.
  for (const chunk of journal.chunks.slice(1, LIMIT)) {
    assert.equal(chunk.state, "pending",
      `criterion A3: a later due chunk must stay pending (found ${chunk.state})`)
    assert.equal(chunk.attempts, 0,
      `criterion A3: a later due chunk must not be attempted (attempts=${chunk.attempts})`)
  }
  // The premise's own guard: with more chunks than the limit, the pass can only stop
  // early through the gate, so a missing quietCheck call shows up as a full pass here.
  assert.equal(journal.chunks.filter((chunk) => chunk.attempts > 0).length, 1,
    "criterion A3: exactly one chunk may be attempted once the gate closes")
})

test("A4 exempts the compaction path from the quiet gate", async () => {
  // Regression this catches: the gate applied to the includeRecent path too, so a
  // compaction-triggered capture defers and the summariser runs with knowledge it has
  // not captured yet. Red if any due chunk is skipped, or deferred is truthy, while
  // includeRecent is true and quietCheck always reports busy.
  const store = createJournalStore(sharedStateHome, "/repo-yield-a4")
  const payload = yieldPayload("yield-a4")
  const handed = []
  let quietChecks = 0
  const result = await flushJournal({
    store, sessionID: "yield-a4-session", messages: [userMessage("u1", payload)],
    options: { ...yieldOptions(), maxFlushChunks: 3 }, includeRecent: true,
    runKin: async (text) => { handed.push(text); return { status: "success", stdout: "staged" } },
    quietCheck: async () => { quietChecks++; return false },
  })
  assert.equal(quietChecks, 0,
    `criterion A4: the compaction path must not consult the quiet gate at all (quietCheck calls=${quietChecks})`)
  assert.equal(handed.length, 3,
    `criterion A4: a compaction pass must attempt every due chunk up to maxFlushChunks despite a busy machine (calls=${handed.length})`)
  assert.ok(!result.deferred,
    `criterion A4: a compaction pass must not report a deferral (got ${JSON.stringify(result.deferred)})`)
  assert.equal(result.attempted, 3,
    `criterion A4: every attempted compaction chunk must be counted (attempted=${result.attempted})`)
})

test("A5 keeps today's behaviour when no quietCheck is supplied", async () => {
  // Regression this catches: quietCheck defaulting to "busy", so every caller that has
  // not been updated stops capturing. Red if a call with no quietCheck argument attempts
  // fewer than maxChunks due chunks or reports deferred.
  const store = createJournalStore(sharedStateHome, "/repo-yield-a5")
  const payload = yieldPayload("yield-a5")
  const handed = []
  const result = await flushJournal({
    store, sessionID: "yield-a5-session", messages: [userMessage("u1", payload)],
    options: yieldOptions(), includeRecent: false,
    runKin: async (text) => { handed.push(text); return { status: "success", stdout: "staged" } },
  })
  assert.equal(handed.length, YIELD_MAX_CHUNKS,
    `criterion A5: with no quietCheck the pass must attempt maxChunks chunks as it does today (calls=${handed.length})`)
  assert.equal(result.attempted, YIELD_MAX_CHUNKS,
    `criterion A5: every chunk must be counted (attempted=${result.attempted})`)
  assert.ok(!result.deferred,
    `criterion A5: a pass with no quietCheck must not report a deferral (got ${JSON.stringify(result.deferred)})`)
})

test("A6 deferring before the first chunk costs nothing and the next pass captures it all", async () => {
  // Regression this catches: a deferral that consumes the pass's limit or marks chunks
  // tried, so the next flush skips them and the content is never captured. Red if the
  // busy-from-the-start pass calls runKin, reports attempted !== 0, or the following
  // permissive pass attempts anything other than exactly the chunks the first pass skipped.
  const store = createJournalStore(sharedStateHome, "/repo-yield-a6")
  const payload = yieldPayload("yield-a6")
  const handed = []
  const deferred = await flushJournal({
    store, sessionID: "yield-a6-session", messages: [userMessage("u1", payload)],
    options: yieldOptions(), includeRecent: false,
    runKin: async (text) => { handed.push(text); return { status: "success", stdout: "staged" } },
    quietCheck: async () => false,
  })
  assert.equal(handed.length, 0,
    `criterion A6: a machine that is already busy must spawn no kin child (calls=${handed.length})`)
  assert.equal(deferred.attempted, 0,
    `criterion A6: a pass that never started a chunk must report attempted 0 (got ${deferred.attempted})`)
  assert.equal(deferred.deferred, true, "premise: the first pass must report the deferral")

  const resumed = []
  const second = await flushJournal({
    store, sessionID: "yield-a6-session", messages: [userMessage("u1", payload)],
    options: yieldOptions(), includeRecent: false,
    runKin: async (text) => { resumed.push(text); return { status: "success", stdout: "staged" } },
    quietCheck: async () => true,
  })
  assert.equal(resumed.length, YIELD_MAX_CHUNKS,
    `criterion A6: the next pass must attempt exactly the chunks the deferred pass skipped (calls=${resumed.length}, expected ${YIELD_MAX_CHUNKS})`)
  // The oracle cannot be the first pass's own payloads: that pass made zero kin calls, so
  // its array is provably empty. A control run with no quietCheck is what "exactly what a
  // normal pass would have done" means. Its own store path and session id, so it shares no
  // journal state with the deferred/resumed pair.
  const control = []
  await flushJournal({
    store: createJournalStore(sharedStateHome, "/repo-yield-a6-control"),
    sessionID: "yield-a6-control-session", messages: [userMessage("u1", payload)],
    options: yieldOptions(), includeRecent: false,
    runKin: async (text) => { control.push(text); return { status: "success", stdout: "staged" } },
  })
  assert.equal(control.length, YIELD_MAX_CHUNKS,
    `premise: the control pass must attempt every chunk with no quietCheck (calls=${control.length})`)
  assert.deepEqual(resumed, control,
    "criterion A6: a deferral that loses, reorders or re-chunks content leaves the resumed pass short of what a normal pass captures")
  assert.ok(!second.deferred,
    `criterion A6: a pass with a permissive quietCheck must not report a deferral (got ${JSON.stringify(second.deferred)})`)
  assert.equal(second.failed, false, "criterion A6: the resumed pass must not report a failure")
})

test("A7 logs one warn line naming the session and the chunks already attempted", async () => {
  // Regression this catches: a deferral that is invisible without debug, so a capture
  // backlog that never drains looks identical to a working one. Red if the deferred pass
  // logs nothing at warn level with debug off, logs more than one line, or omits the
  // session id or the attempted count.
  const store = createJournalStore(sharedStateHome, "/repo-yield-a7")
  const payload = yieldPayload("yield-a7")
  const handed = []
  const lines = []
  const realWarn = console.warn
  console.warn = (...args) => lines.push(args.map(String).join(" "))
  try {
    const result = await flushJournal({
      store, sessionID: "yield-a7-session", messages: [userMessage("u1", payload)],
      options: yieldOptions(), includeRecent: false,
      runKin: async (text) => { handed.push(text); return { status: "success", stdout: "staged" } },
      quietCheck: async () => handed.length === 0,
    })
    assert.equal(result.deferred, true, "premise: the pass must have deferred")
    assert.equal(handed.length, 1, "premise: exactly one chunk must have been attempted")
    const deferrals = lines.filter((line) => line.includes("yield-a7-session") && /\b1\b/.test(line))
    assert.equal(deferrals.length, 1,
      `criterion A7: a deferred pass must emit exactly one warn line naming the session and the attempted count (warn lines=${JSON.stringify(lines)})`)
  } finally {
    console.warn = realWarn
  }
})

test("A8 the idle capture path defers while the shared heartbeat is fresh and never at cooldown 0", async () => {
  // Regression this catches: the wiring passing no quietCheck (or one that ignores the
  // heartbeat), so a background capture keeps spawning kin children under a live turn.
  // Harness note: the plugin's runKin is private, so this reaches the wiring through the
  // real spawn seam and observes the deferral as kin children that were never spawned
  // plus a journal whose chunks are untouched — the closest the harness allows.
  // Red if a compact-hook child is spawned while the heartbeat is younger than
  // idleCooldownMs, if a seeded heartbeat (the no-idle-event case) stops the capture at
  // all, or if idleCooldownMs 0 defers.
  const directory = join(root, "yield-wire-proj")
  const sessionID = "yield-wire-session"
  const COOLDOWN_MS = 20_000
  const backlog = [userMessage("u-seed", "yield wiring backlog awaiting a quiet machine")]
  const backlogText = serializeMessage(backlog[0])
  const perInstance = async (stateRoot, instance, idleCooldownMs) => {
    const store = createJournalStore(stateRoot, directory)
    await seedJournal(store, sessionID, [{
      key: messageKey(backlog[0], backlogText), id: "u-seed", source: backlogText,
      topic: "yield wiring", captured: false,
      chunks: [{ body: backlogText, state: "pending", attempts: 0, nextAttemptAt: 0, firstSeenAt: Date.now() }],
    }])
    const spawned = spawnRecorder()
    const fixture = await idleCooldownFixture({
      moduleUrl: `../plugins/kindex-compaction/index.js?instance=${instance}`,
      stateRoot, directory, workspaceID: `ws-${instance}`, sessionID,
      messages: [], idleCooldownMs,
    })
    return { store, spawned, fixture }
  }
  let busy
  let quiet
  let zero
  try {
    // Case 1: heartbeat written less than idleCooldownMs ago -> the pass must defer.
    // No idle event is fed, so the only capture trigger is the startup sweep, and the
    // only thing that can stop it is the heartbeat check the wiring supplies.
    const busyRoot = await mkdtemp(join(tempRoot, "kindex-yield-busy-state-"))
    busy = await perInstance(busyRoot, "yield-wire-busy", COOLDOWN_MS)
    await mkdir(dirname(heartbeatFile(busyRoot)), { recursive: true })
    await writeFile(heartbeatFile(busyRoot), String(Date.now()))
    await sleep(300)
    assert.equal(compactHookCalls(busy.spawned), 0,
      `criterion A8: no kin compact-hook child may start while the shared heartbeat is younger than idleCooldownMs (spawned=${busy.spawned.map(({ args }) => args.join(" ")).join(" | ")})`)
    const busyChunks = (await busy.store.read(sessionID)).messages[0].chunks
    assert.equal(busyChunks[0].state, "pending",
      `criterion A8: a deferred chunk must stay pending (found ${busyChunks[0].state})`)
    assert.equal(busyChunks[0].attempts, 0,
      `criterion A8: a deferred chunk must not be attempted (attempts=${busyChunks[0].attempts})`)

    // Case 2: no heartbeat file at all -> quiet, so the same capture must run.
    const quietRoot = await mkdtemp(join(tempRoot, "kindex-yield-quiet-state-"))
    quiet = await perInstance(quietRoot, "yield-wire-quiet", COOLDOWN_MS)
    assert.equal(await heartbeatExists(quietRoot), false, "premise: a missing heartbeat file is the quiet case")
    const captured = await waitFor(async () => compactHookCalls(quiet.spawned) > 0, 400, 10)
    assert.equal(captured, true,
      `criterion A8: a missing heartbeat file must be treated as quiet and the capture must run (spawned=${quiet.spawned.map(({ args }) => args.join(" ")).join(" | ")})`)

    // Case 3: idleCooldownMs 0 -> the gate is off, so a fresh heartbeat must not defer.
    const zeroRoot = await mkdtemp(join(tempRoot, "kindex-yield-zero-state-"))
    zero = await perInstance(zeroRoot, "yield-wire-zero", 0)
    await mkdir(dirname(heartbeatFile(zeroRoot)), { recursive: true })
    await writeFile(heartbeatFile(zeroRoot), String(Date.now()))
    const uncapped = await waitFor(async () => compactHookCalls(zero.spawned) > 0, 400, 10)
    assert.equal(uncapped, true,
      `criterion A8: idleCooldownMs 0 must never defer a capture, even with a fresh heartbeat (spawned=${zero.spawned.map(({ args }) => args.join(" ")).join(" | ")})`)
  } finally {
    for (const instance of [busy, quiet, zero]) {
      try { await instance?.fixture?.cleanup() } catch {}
    }
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// ── global idle journal drain (ACCEPTANCE.md) ─────────────────────────────────
// A session whose journal holds due pending chunks but that never fires its own
// session.execution.succeeded is invisible to the pendingIdle drain, so its backlog
// sits forever. The idle flush must also drain every stored journal with due
// chunks, through flushStoredJournal, which needs no live session.

// A drainStoredJournals harness. The exported symbol does not exist yet, so every
// test that uses it fails at the premise assert rather than at a TypeError deep in
// the implementation.
const drainStoredJournals = compactionPlugin.drainStoredJournals ?? null
const requireDrain = () => {
  assert.ok(drainStoredJournals,
    'criterion A5/A6/A7: plugins/kindex-compaction/index.js must export drainStoredJournals({ store, options, runKin, enqueue, quietCheck, skip, limit, now, shouldStop }) — without it the idle flush drains only this process\'s pendingIdle set, so a session that never fires its own idle event keeps its pending chunks forever')
  return drainStoredJournals
}

// A journal with one due pending chunk per message, written straight to disk so the
// writing process's liveSessions set never sees it (that is the foreign-journal case
// the drain exists for). Returns the journal file path (so a test can pin its mtime)
// plus the bodies it actually wrote: a test that asserts on a hand-written string this
// helper never writes can only ever count zero kin calls.
const foreignJournal = async (store, sessionID, tag, chunkCount) => {
  const bodies = Array.from({ length: chunkCount },
    (_, index) => `${tag} pending chunk ${index} awaiting a global idle journal drain`)
  await seedJournal(store, sessionID, bodies.map((body, index) => ({
    key: `${tag}-key-${index}`, id: `${tag}-msg-${index}`, source: body, topic: `${tag} backlog`,
    captured: false,
    chunks: [{ body, state: "pending", attempts: 0, nextAttemptAt: 0, firstSeenAt: Date.now() }],
  })))
  return {
    sessionID,
    bodies,
    file: join(store.dir, `${createHash("sha256").update(sessionID).digest("hex")}.json`),
  }
}

// Spawns whose stdin carries one of the given chunk bodies. The recorder is
// process-global, so filtering by payload is what keeps a foreign journal's kin
// calls separate from the fixture session's own capture.
const kinCallsFor = (spawned, bodies) => spawned.filter(({ args, input }) =>
  args.includes("compact-hook") && bodies.some((body) => (input || "").includes(body)))

const chunkFields = (chunk) => Object.keys(chunk).sort().join(",")
const DRAIN_OPTIONS = { ...options, maxChunks: 8, abandonAfterMs: 365 * DAY_MS, abandonAfterChunks: 1_000_000 }

test("A1 flushStoredJournal skips a pending chunk that is still waiting out its backoff", async () => {
  // Falsifier: the loop at index.js:522-526 tests only chunk.state !== "pending", with
  // no nextAttemptAt check (flushJournal has one at index.js:474). Red if the chunk in
  // backoff is handed to kin, or if two kin calls run for the journal.
  const store = createJournalStore(sharedStateHome, "/repo-drain-a1")
  const now = Date.now()
  const inBackoff = "chunk deliberately parked in backoff, must not be retried this pass"
  const due = "chunk due right now, the only one this pass may send to kin"
  await seedJournal(store, "drain-a1-session", [
    { key: "drain-a1-backoff", id: "u-backoff", source: inBackoff, topic: "drain a1", captured: false,
      chunks: [{ body: inBackoff, state: "pending", attempts: 2, nextAttemptAt: now + 60_000, firstSeenAt: now - 60_000 }] },
    { key: "drain-a1-due", id: "u-due", source: due, topic: "drain a1", captured: false,
      chunks: [{ body: due, state: "pending", attempts: 0, nextAttemptAt: 0, firstSeenAt: now - 60_000 }] },
  ])
  const handed = []
  try {
    const result = await flushStoredJournal({
      store, sessionID: "drain-a1-session", options: DRAIN_OPTIONS,
      runKin: async (text) => { handed.push(text); return { status: "success", stdout: "staged" } },
      now,
    })
    assert.equal(handed.length, 1,
      `criterion A1: exactly one kin call may run when one of two pending chunks is in backoff (kin calls=${handed.length})`)
    assert.ok(handed[0]?.includes(due),
      `criterion A1: the kin call must be the due chunk, not the one parked in backoff (handed=${JSON.stringify(handed)})`)
    assert.equal(result.attempted, 1,
      `criterion A1: the backoff-skipped chunk must not count as attempted (attempted=${result.attempted})`)
    const journal = await store.read("drain-a1-session")
    const parked = journal.messages[0].chunks[0]
    assert.equal(parked.state, "pending",
      `criterion A1: a chunk waiting out its backoff must stay pending (found ${parked.state})`)
    assert.equal(parked.attempts, 2,
      `criterion A1: a chunk waiting out its backoff must not be attempted (attempts=${parked.attempts})`)
    assert.equal(parked.nextAttemptAt, now + 60_000,
      `criterion A1: skipping a chunk in backoff must not rewrite its backoff window (found ${parked.nextAttemptAt})`)
  } finally {
    resetKinLockForTests()
  }
})

test("A2 flushStoredJournal stops at an explicit maxChunks and leaves the rest unpenalised", async () => {
  // Falsifier: flushStoredJournal takes no maxChunks today and loops to the end of the
  // journal, and its loop has no budget line at all. Red if more than one kin call runs
  // for maxChunks: 1, if attempted is not 1, or if either unreached chunk gains an
  // attempt, a backoff, a state change, or any attempt-record field.
  const store = createJournalStore(sharedStateHome, "/repo-drain-a2")
  const now = Date.now()
  const bodies = [0, 1, 2].map((index) => `drain a2 due chunk number ${index} in a three chunk backlog`)
  await seedJournal(store, "drain-a2-session", bodies.map((body, index) => ({
    key: `drain-a2-key-${index}`, id: `u-a2-${index}`, source: body, topic: "drain a2", captured: false,
    chunks: [{ body, state: "pending", attempts: 0, nextAttemptAt: 0, firstSeenAt: now - 60_000 }],
  })))
  const handed = []
  try {
    const result = await flushStoredJournal({
      store, sessionID: "drain-a2-session", options: DRAIN_OPTIONS,
      runKin: async (text) => { handed.push(text); return { status: "success", stdout: "staged" } },
      now, maxChunks: 1,
    })
    assert.equal(handed.length, 1,
      `criterion A2: maxChunks: 1 must allow exactly one kin call (kin calls=${handed.length})`)
    assert.equal(result.attempted, 1,
      `criterion A2: attempted must count the one chunk that ran (attempted=${result.attempted})`)
    const journal = await store.read("drain-a2-session")
    for (const index of [1, 2]) {
      const chunk = journal.messages[index].chunks[0]
      assert.equal(chunk.state, "pending",
        `criterion A2: a chunk beyond maxChunks must stay pending (chunk ${index}: ${chunk.state})`)
      assert.equal(chunk.attempts, 0,
        `criterion A2: a chunk beyond maxChunks must not be attempted (chunk ${index}: attempts=${chunk.attempts})`)
      assert.equal(chunk.nextAttemptAt, 0,
        `criterion A2: a chunk beyond maxChunks must keep its nextAttemptAt (chunk ${index}: ${chunk.nextAttemptAt})`)
      assert.equal(chunkFields(chunk), "attempts,body,firstSeenAt,nextAttemptAt,state",
        `criterion A2: a chunk beyond maxChunks must gain no attempt-record fields (chunk ${index}: ${chunkFields(chunk)})`)
    }
  } finally {
    resetKinLockForTests()
  }
})

test("A3 flushStoredJournal yields to quietCheck and never interrupts a started kin call", async () => {
  // Falsifier: flushStoredJournal takes no quietCheck today, so a background drain
  // spawns kin children straight through a live turn. Red if a busy-from-the-start gate
  // still calls runKin or omits deferred: true, if a true-then-false gate allows a
  // second kin call, or if any chunk is mutated by a pass that never started it.
  const now = Date.now()
  const bodies = [0, 1, 2].map((index) => `drain a3 due chunk number ${index} for the machine quiet gate`)
  const seed = async (sessionID) => {
    const store = createJournalStore(sharedStateHome, `/repo-drain-a3-${sessionID}`)
    await seedJournal(store, sessionID, bodies.map((body, index) => ({
      key: `drain-a3-key-${index}`, id: `u-a3-${index}`, source: body, topic: "drain a3", captured: false,
      chunks: [{ body, state: "pending", attempts: 0, nextAttemptAt: 0, firstSeenAt: now - 60_000 }],
    })))
    return store
  }
  const runKin = (handed) => async (text) => {
    handed.push(text)
    return { status: "success", stdout: "staged" }
  }
  try {
    // Case 1: the machine is already busy -> nothing may start and nothing is mutated.
    const busyStore = await seed("drain-a3-busy")
    const busyHanded = []
    const busy = await flushStoredJournal({
      store: busyStore, sessionID: "drain-a3-busy", options: DRAIN_OPTIONS,
      runKin: runKin(busyHanded), now, quietCheck: async () => false,
    })
    assert.equal(busyHanded.length, 0,
      `criterion A3: a machine that is already busy must spawn no kin child (kin calls=${busyHanded.length})`)
    assert.equal(busy.attempted, 0,
      `criterion A3: a pass that never started a chunk must report attempted 0 (attempted=${busy.attempted})`)
    assert.equal(busy.deferred, true,
      `criterion A3: a pass stopped by the quiet gate before its first kin call must report deferred: true (got ${JSON.stringify(busy.deferred)})`)
    const busyJournal = await busyStore.read("drain-a3-busy")
    for (const index of [0, 1, 2]) {
      const chunk = busyJournal.messages[index].chunks[0]
      assert.equal(chunk.state, "pending",
        `criterion A3: a deferred pass must leave chunk ${index} pending (found ${chunk.state})`)
      assert.equal(chunk.attempts, 0,
        `criterion A3: a deferred pass must not attempt chunk ${index} (attempts=${chunk.attempts})`)
      assert.equal(chunk.nextAttemptAt, 0,
        `criterion A3: a deferred pass must not set a backoff on chunk ${index} (found ${chunk.nextAttemptAt})`)
      assert.equal(chunkFields(chunk), "attempts,body,firstSeenAt,nextAttemptAt,state",
        `criterion A3: a deferred pass must not mutate chunk ${index} at all (fields=${chunkFields(chunk)})`)
    }

    // Case 2: quiet for the first call, busy for the second -> exactly one call, and it
    // runs to completion rather than being killed mid-flight.
    const midStore = await seed("drain-a3-mid")
    const midHanded = []
    const mid = await flushStoredJournal({
      store: midStore, sessionID: "drain-a3-mid", options: DRAIN_OPTIONS,
      runKin: runKin(midHanded), now, quietCheck: async () => midHanded.length === 0,
    })
    assert.equal(midHanded.length, 1,
      `criterion A3: a quietCheck that goes busy after the first call must allow exactly one kin call (kin calls=${midHanded.length})`)
    assert.equal(mid.attempted, 1,
      `criterion A3: the completed call must count as attempted (attempted=${mid.attempted})`)
    assert.equal(mid.deferred, true,
      `criterion A3: a pass stopped between calls must report deferred: true (got ${JSON.stringify(mid.deferred)})`)
    const midJournal = await midStore.read("drain-a3-mid")
    assert.equal(midJournal.messages[0].chunks[0].state, "staged",
      `criterion A3: a kin call that started must run to completion and settle its chunk (found ${midJournal.messages[0].chunks[0].state})`)
    for (const index of [1, 2]) {
      const chunk = midJournal.messages[index].chunks[0]
      assert.equal(chunk.state, "pending",
        `criterion A3: a chunk after the gate closed must stay pending (chunk ${index}: ${chunk.state})`)
      assert.equal(chunk.attempts, 0,
        `criterion A3: a chunk after the gate closed must not be attempted (chunk ${index}: attempts=${chunk.attempts})`)
    }
  } finally {
    resetKinLockForTests()
  }
})

test("A4 the deleted-session drain still drains every due chunk with no maxChunks or quietCheck", async () => {
  // Falsifier: maxChunks defaulting to options.maxChunks, or quietCheck defaulting to
  // "busy", so the session.deleted drain (index.js:857, which passes neither) stops
  // capturing whole journals in one pass or defers on a busy machine. Red if fewer than
  // all 5 due chunks are handed to kin, or if the result reports a deferral.
  const store = createJournalStore(sharedStateHome, "/repo-drain-a4")
  const now = Date.now()
  const bodies = [0, 1, 2, 3, 4].map((index) => `drain a4 due chunk number ${index} of a deleted session's journal`)
  await seedJournal(store, "drain-a4-session", bodies.map((body, index) => ({
    key: `drain-a4-key-${index}`, id: `u-a4-${index}`, source: body, topic: "drain a4", captured: false,
    chunks: [{ body, state: "pending", attempts: 0, nextAttemptAt: 0, firstSeenAt: now - 60_000 }],
  })))
  const handed = []
  try {
    // Exactly the argument list index.js:857 uses: no maxChunks, no quietCheck, and an
    // options object whose maxChunks is far below the chunk count.
    const result = await flushStoredJournal({
      store, sessionID: "drain-a4-session",
      options: { ...DRAIN_OPTIONS, maxChunks: 2 },
      runKin: async (text) => { handed.push(text); return { status: "success", stdout: "staged" } },
      now,
    })
    assert.equal(handed.length, bodies.length,
      `criterion A4: the deleted-session drain must attempt every due chunk in one call even with options.maxChunks 2 (kin calls=${handed.length}, expected ${bodies.length})`)
    for (const body of bodies) {
      assert.ok(handed.some((text) => text.includes(body)),
        `criterion A4: the deleted-session drain dropped chunk "${body}" instead of draining it`)
    }
    assert.equal(result.attempted, bodies.length,
      `criterion A4: every drained chunk must be counted (attempted=${result.attempted})`)
    assert.ok(!result.deferred,
      `criterion A4: the deleted-session drain must never report a deferral, it is the last chance to capture (got ${JSON.stringify(result.deferred)})`)
    assert.equal(result.failed, false, "criterion A4: a successful drain must not report a failure")
  } finally {
    resetKinLockForTests()
  }
})

test("A5 the idle flush drains a foreign journal for a session that never fired its own idle event", async () => {
  // Falsifier: flushPendingIdle drains only this process's pendingIdle set, so a journal
  // written by another process is never touched. Red if no kin call carries one of the
  // bodies foreignJournal seeded, or if the fixture session's own capture stops. Red in a
  // different way if the drain tries to read the foreign session's live context: the
  // fixture's ctx.session.context throws for any other sessionID, so the spawn never
  // happens and the same assert goes red.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-drain-a5-state-"))
  const directory = join(root, "drain-a5-proj")
  const ownMessage = "drain a5 own session idle capture, a recorder that sees nothing is not evidence of a missing drain"
  const spawned = spawnRecorder()
  try {
    const store = createJournalStore(stateRoot, directory)
    const foreign = await foreignJournal(store, "drain-a5-foreign", "drain-a5-foreign", 1)
    assert.ok(await waitFor(async () => {
      const listed = await store.list({ includeLive: true })
      return listed.some(({ sessionID }) => sessionID === foreign.sessionID)
    }, 100, 5), `premise: the seeded foreign journal must be listable in ${store.dir}`)

    const fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=drain-a5",
      stateRoot, directory, workspaceID: "ws-drain-a5", sessionID: "drain-a5-own",
      messages: [userMessage("u1", ownMessage)], idleCooldownMs: 100,
    })
    fixture.feed.push(idleEvent("drain-a5-own", directory, "ws-drain-a5"))
    // Premise for the criterion below: this recorder does see the fixture session's own
    // idle capture. Without it, a matcher that matches nothing would report a missing
    // drain that never happened.
    const own = await waitFor(async () => kinCallsFor(fixture.spawned, [ownMessage]).length > 0, 400, 10)
    assert.equal(own, true,
      `premise: this recorder must observe the fixture session's own idle capture before its absence can prove anything (own-session kin calls=${kinCallsFor(fixture.spawned, [ownMessage]).length}, all spawns=${fixture.spawned.map(({ args }) => args.join(" ")).join(" | ")})`)
    const drained = await waitFor(async () => kinCallsFor(fixture.spawned, foreign.bodies).length > 0, 400, 10)
    assert.equal(drained, true,
      `criterion A5: the idle flush must drain a stored journal whose session never fired its own idle event (foreign kin calls=${kinCallsFor(fixture.spawned, foreign.bodies).length}, all spawns=${fixture.spawned.map(({ args }) => args.join(" ")).join(" | ")})`)
    assert.ok(kinCallsFor(fixture.spawned, [ownMessage]).length > 0,
      "criterion A5: the journal drain must not replace the fixture session's own idle capture")
    await fixture.cleanup()
  } finally {
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

test("A6 the journal drain stops between kin calls when a fresh idle heartbeat lands", async () => {
  // Falsifier: drainStoredJournals passing no quietCheck, so a background drain keeps
  // handing kin children to a machine that just went busy. Red if a second foreign
  // kin call is recorded after the heartbeat, or if an unreached chunk gains an attempt,
  // a backoff, a state change, or an attempt-record field.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-drain-a6-state-"))
  const directory = join(root, "drain-a6-proj")
  const store = createJournalStore(stateRoot, directory)
  const ownSession = "drain-a6-own"
  await seedJournal(store, ownSession, [
    { key: "drain-a6-own-key", id: "u-a6-own", source: "drain a6 own session journal, skipped by this drain",
      topic: "drain a6 own", captured: false,
      chunks: [{ body: "drain a6 own session journal, skipped by this drain",
        state: "pending", attempts: 0, nextAttemptAt: 0, firstSeenAt: Date.now() }] },
  ])
  const foreignJournals = []
  for (const sessionID of ["drain-a6-foreign-a", "drain-a6-foreign-b"]) {
    foreignJournals.push(await foreignJournal(store, sessionID, sessionID, 3))
  }
  // Newest mtime first, so the drain's first kin call is the FIRST chunk of the journal
  // it drains first: the heartbeat lands there, and quietCheck is consulted again before
  // that journal's second chunk. With the oldest-first ordering the heartbeat would land
  // on the last chunk of the oldest journal, quietCheck would never be consulted again,
  // and the test would count 3 calls for a drain that yielded exactly when it should have.
  for (const [index, seeded] of [...foreignJournals].reverse().entries()) {
    const at = new Date(1_700_000_000_000 + index * 1000)
    await utimes(seeded.file, at, at)
  }
  // Records the text of every kin call this drain makes. An injected runKin never
  // reaches Bun.spawn, so a spawn recorder would structurally count zero; the payload
  // handed to runKin is the only channel this test can observe.
  const kinCalls = []
  try {
    assert.ok(await waitFor(async () => {
      const listed = await store.list({ includeLive: true })
      return listed.length === foreignJournals.length + 1
    }, 100, 5), `premise: both seeded foreign journals and the own-session journal must be listable in ${store.dir}`)
    let heartbeatWritten = false
    const foreignBodies = foreignJournals.flatMap((seeded) => seeded.bodies)
    const result = await requireDrain()({
      store, options: DRAIN_OPTIONS,
      runKin: async (text) => {
        kinCalls.push(text)
        if (!heartbeatWritten) {
          heartbeatWritten = true
          await mkdir(dirname(heartbeatFile(stateRoot)), { recursive: true })
          await writeFile(heartbeatFile(stateRoot), String(Date.now()))
        }
        return { status: "success", stdout: "staged" }
      },
      enqueue: (_sessionID, task) => task(),
      quietCheck: async () => !heartbeatWritten,
      // The own-session journal is not part of this criterion: the drain is called
      // directly, so there is no own-session idle capture to observe, and the criterion
      // counts only the foreign journals' calls.
      skip: new Set([ownSession]),
      now: Date.now(),
    })
    const calls = kinCalls.filter((text) => foreignBodies.some((body) => text.includes(body)))
    // Premise for the criterion below: this recorder does see a real kin call carrying
    // one of the bodies foreignJournal wrote, and exactly one of them. Without it, a
    // matcher that matched nothing would report zero foreign calls and a drain that
    // never ran would look correct.
    assert.equal(calls.length, 1,
      `premise: this recorder must observe exactly one kin call carrying a foreign journal's chunk body before a foreign count of one can prove anything (recorded kin calls=${kinCalls.length}, foreign kin calls=${calls.length})`)
    assert.equal(calls.length, 1,
      `criterion A6: the drain must stop before the next kin call once a fresh .last-idle heartbeat lands (foreign kin calls=${calls.length})`)
    assert.equal(heartbeatWritten, true, "premise: the drain must have made its first kin call, which writes the fresh heartbeat")
    assert.equal(result.attempted, 1,
      `criterion A6: a drain that yields mid-pass must report the one chunk it reached and no more (attempted=${result.attempted})`)
    // The journal whose first chunk was reached is the one with the newest foreign mtime;
    // its untouched chunks plus the other journal's full backlog are what the yielded pass
    // must leave alone.
    let reached = 0
    for (const { sessionID } of foreignJournals) {
      const journal = await store.read(sessionID)
      const unreached = journal.messages.flatMap((item) => item.chunks).filter((chunk) =>
        !calls.some((text) => text.includes(chunk.body)))
      reached += journal.messages.flatMap((item) => item.chunks).length - unreached.length
      assert.ok(unreached.length > 0, `premise: ${sessionID} must still have chunks the yielded pass did not reach`)
      for (const chunk of unreached) {
        assert.equal(chunk.state, "pending",
          `criterion A6: a chunk the yielded pass did not reach must stay pending in ${sessionID} (found ${chunk.state})`)
        assert.equal(chunk.attempts, 0,
          `criterion A6: a chunk the yielded pass did not reach must not be attempted in ${sessionID} (attempts=${chunk.attempts})`)
        assert.equal(chunk.nextAttemptAt, 0,
          `criterion A6: a chunk the yielded pass did not reach must earn no backoff in ${sessionID} (found ${chunk.nextAttemptAt})`)
      }
    }
    assert.equal(reached, 1,
      `criterion A6: exactly one foreign chunk may have been handed to kin, the one before the heartbeat landed (reached=${reached})`)
  } finally {
    resetKinLockForTests()
  }
})

test("A7 one idle flush drains at most maxChunks foreign chunks across all journals", async () => {
  // Falsifier: drainStoredJournals with no budget, or a budget that resets per journal,
  // so one idle window hands kin 15 chunks back-to-back. Red if more than 2 foreign
  // kin calls are recorded in one pass, or if the pass reports more attempted than its
  // limit, or if a chunk beyond the budget loses its pending state or gains an attempt.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-drain-a7-state-"))
  const directory = join(root, "drain-a7-proj")
  const store = createJournalStore(stateRoot, directory)
  const ownSession = "drain-a7-own"
  await seedJournal(store, ownSession, [
    { key: "drain-a7-own-key", id: "u-a7-own", source: "drain a7 own session journal, skipped by this drain",
      topic: "drain a7 own", captured: false,
      chunks: [{ body: "drain a7 own session journal, skipped by this drain",
        state: "pending", attempts: 0, nextAttemptAt: 0, firstSeenAt: Date.now() }] },
  ])
  const foreignJournals = []
  for (const sessionID of ["drain-a7-foreign-1", "drain-a7-foreign-2", "drain-a7-foreign-3"]) {
    const seeded = await foreignJournal(store, sessionID, sessionID, 5)
    // Distinct, ordered mtimes so the oldest-first ordering is deterministic. The
    // own-session journal keeps the newest mtime, so it is last in the drain's order.
    const at = new Date(1_700_000_000_000 + foreignJournals.length * 1000)
    await utimes(seeded.file, at, at)
    foreignJournals.push(seeded)
  }
  // Records the text of every kin call this drain makes. An injected runKin never
  // reaches Bun.spawn, so a spawn recorder would structurally count zero; the payload
  // handed to runKin is the only channel this test can observe.
  const kinCalls = []
  try {
    assert.ok(await waitFor(async () => (await store.list({ includeLive: true })).length === foreignJournals.length + 1, 100, 5),
      `premise: all three seeded foreign journals and the own-session journal must be listable in ${store.dir}`)
    const LIMIT = 2
    const foreignBodies = foreignJournals.flatMap((seeded) => seeded.bodies)
    const result = await requireDrain()({
      store, options: { ...DRAIN_OPTIONS, maxChunks: LIMIT },
      runKin: async (text) => {
        kinCalls.push(text)
        return { status: "success", stdout: "staged" }
      },
      enqueue: (_sessionID, task) => task(),
      // The own-session journal is not part of this criterion: the drain is called
      // directly, so there is no own-session idle capture to observe, and the criterion
      // counts only foreign calls.
      skip: new Set([ownSession]),
      now: Date.now(),
    })
    const calls = kinCalls.filter((text) => foreignBodies.some((body) => text.includes(body)))
    // Premise for the criterion below: this recorder does see kin calls carrying the
    // bodies foreignJournal wrote. Without it, a matcher that matched nothing would
    // report zero calls and an absent drain would look like a satisfied cap.
    assert.ok(calls.length > 0,
      `premise: this recorder must observe at least one kin call carrying a foreign journal's chunk body before a capped count can prove anything (recorded kin calls=${kinCalls.length})`)
    assert.equal(calls.length, LIMIT,
      `criterion A7: one idle journal drain must spend at most maxChunks (${LIMIT}) kin calls across all journals (foreign kin calls=${calls.length})`)
    assert.equal(result.attempted, LIMIT,
      `criterion A7: the drain must report the chunks it attempted, capped by its limit (attempted=${result.attempted})`)
    const untouched = []
    for (const { sessionID } of foreignJournals) {
      const journal = await store.read(sessionID)
      untouched.push(...journal.messages.flatMap((item) => item.chunks).filter((chunk) =>
        !calls.some((text) => text.includes(chunk.body))))
    }
    assert.equal(untouched.length, foreignBodies.length - LIMIT,
      `criterion A7: the chunks beyond the per-pass budget must be left for the next pass (untouched=${untouched.length}, expected ${foreignBodies.length - LIMIT})`)
    for (const chunk of untouched) {
      assert.equal(chunk.state, "pending",
        `criterion A7: a chunk beyond the per-pass budget must stay pending (found ${chunk.state})`)
      assert.equal(chunk.attempts, 0,
        `criterion A7: a chunk beyond the per-pass budget must not be attempted (attempts=${chunk.attempts})`)
      assert.equal(chunk.nextAttemptAt, 0,
        `criterion A7: a chunk beyond the per-pass budget must earn no backoff (found ${chunk.nextAttemptAt})`)
    }
  } finally {
    resetKinLockForTests()
  }
})

test("A8 store.list hides journals this process wrote by default and reveals them with includeLive", async () => {
  // Falsifier: list() gaining includeLive with a default of true, which would make the
  // startup sweep re-capture this process's own live sessions. Red if the default list
  // includes the session this store wrote, or if list({ includeLive: true }) omits it.
  const store = createJournalStore(sharedStateHome, "/repo-drain-a8")
  const sessionID = "drain-a8-live-session"
  const body = "drain a8 journal written through store dot write by this very process"
  await seedJournal(store, sessionID, [{
    key: "drain-a8-key", id: "u-a8", source: body, topic: "drain a8", captured: false,
    chunks: [{ body, state: "pending", attempts: 0, nextAttemptAt: 0, firstSeenAt: Date.now() }],
  }])
  await store.write(sessionID, await store.read(sessionID))
  const defaultList = await store.list()
  assert.equal(defaultList.some(({ sessionID: listed }) => listed === sessionID), false,
    `criterion A8: list() must keep hiding a journal this process wrote (listed=${JSON.stringify(defaultList.map(({ sessionID: listed }) => listed))})`)
  const withLive = await store.list({ includeLive: true })
  assert.ok(withLive.some(({ sessionID: listed }) => listed === sessionID),
    `criterion A8: list({ includeLive: true }) must reveal a journal this process wrote (listed=${JSON.stringify(withLive.map(({ sessionID: listed }) => listed))})`)
  assert.ok(withLive.some(({ mtimeMs }) => typeof mtimeMs === "number"),
    "criterion A8: includeLive must keep the existing list entry shape, mtimeMs included, because the drain orders journals by it")
})

test("A9 idleCooldownMs 0 captures immediately and runs no journal-drain pass", async () => {
  // Falsifier: the drain wired in unconditionally rather than behind the cooldown path,
  // so the default configuration starts background kin children outside any quiet
  // window. Red if the immediate capture stops, if a .last-idle heartbeat appears, or if
  // a foreign journal's chunk is handed to kin.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-drain-a9-state-"))
  const directory = join(root, "drain-a9-proj")
  const spawned = spawnRecorder()
  try {
    const store = createJournalStore(stateRoot, directory)
    const seeded = await foreignJournal(store, "drain-a9-foreign", "drain-a9-foreign", 1)
    const fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=drain-a9",
      stateRoot, directory, workspaceID: "ws-drain-a9", sessionID: "drain-a9-own",
      messages: [userMessage("u1", "drain a9 immediate capture at cooldown zero")], idleCooldownMs: 0,
    })
    fixture.feed.push(idleEvent("drain-a9-own", directory, "ws-drain-a9"))
    const captured = await waitFor(async () => compactHookCalls(fixture.spawned) > 0, 400, 10)
    assert.equal(captured, true,
      "criterion A9: idleCooldownMs 0 must still capture on session.execution.succeeded immediately")
    assert.equal(await heartbeatExists(stateRoot), false,
      "criterion A9: idleCooldownMs 0 must not write the shared .last-idle heartbeat file")
    assert.equal(kinCallsFor(fixture.spawned, seeded.bodies).length, 0,
      `criterion A9: idleCooldownMs 0 must run no journal-drain pass, so a foreign journal's chunks stay untouched (foreign kin calls=${kinCallsFor(fixture.spawned, seeded.bodies).length})`)
    const foreignChunks = (await store.read("drain-a9-foreign")).messages[0].chunks
    assert.equal(foreignChunks[0].state, "pending",
      `criterion A9: a foreign chunk must stay pending through a cooldown 0 idle (found ${foreignChunks[0].state})`)
    assert.equal(foreignChunks[0].attempts, 0,
      `criterion A9: a foreign chunk must not be attempted by a cooldown 0 idle (attempts=${foreignChunks[0].attempts})`)
    await fixture.cleanup()
  } finally {
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

test("A10 the plugin README documents the global idle journal drain", async () => {
  // Falsifier: the drain ships without documentation, so the next reader cannot tell a
  // 15-kin-call idle window from a bug. Red if README.md never names the drain, or names
  // it without the trigger, the per-pass maxChunks cap, or the machine-quiet yield.
  const readme = await readFile(new URL("../plugins/kindex-compaction/README.md", import.meta.url), "utf8")
  const sentences = readme.replace(/\s+/g, " ").split(/(?<=[.!?]) /)
  const about = sentences.filter((line) => /journal/i.test(line) && /drain/i.test(line))
  assert.ok(about.length > 0,
    "criterion A10: README.md must have at least one sentence about draining stored journals")
  const joined = about.join(" ")
  assert.ok(/idle/i.test(joined),
    `criterion A10: the journal-drain sentence must name what triggers it (the idle flush); found ${JSON.stringify(about)}`)
  assert.ok(/maxChunks/.test(joined),
    `criterion A10: the journal-drain sentence must state the per-pass cap on maxChunks; found ${JSON.stringify(about)}`)
  assert.ok(/quiet|heartbeat/i.test(joined),
    `criterion A10: the journal-drain sentence must state that it yields to the machine-quiet gate; found ${JSON.stringify(about)}`)
})

test("A11 flushStoredJournal treats a lock-busy kin result as a skip, not a capture", async () => {
  // Falsifier: flushStoredJournal has no result.status === "skipped" branch, so a
  // lock-busy kin result falls through to chunk.state = stateAfter(result) at
  // index.js:551, and stateAfter (index.js:199) maps a non-failure with staged null
  // to "unparseable" — a terminal state that silently discards the capture. Red if
  // the skipped chunk is anything but pending with attempts 0, if it gains a
  // nextAttemptAt or lastError, if the result omits skipped: true, or if a later
  // chunk in the same journal is attempted. Part 2 is red while the skipped result
  // is never returned: drainStoredJournals' result.skipped break (index.js:577) can
  // only fire once flushStoredJournal reports the skip, so today the second journal
  // is drained and its chunk reaches runKin.
  const store = createJournalStore(sharedStateHome, "/repo-drain-a11")
  const now = Date.now()
  const skippedBody = "drain a11 chunk that hit the kin lock, must be retried untouched later"
  const laterBody = "drain a11 chunk after the lock-busy one, must not be attempted this pass"
  await seedJournal(store, "drain-a11-session", [
    { key: "drain-a11-skipped", id: "u-a11-skipped", source: skippedBody, topic: "drain a11", captured: false,
      chunks: [{ body: skippedBody, state: "pending", attempts: 0, nextAttemptAt: 0, firstSeenAt: now - 60_000 }] },
    { key: "drain-a11-later", id: "u-a11-later", source: laterBody, topic: "drain a11", captured: false,
      chunks: [{ body: laterBody, state: "pending", attempts: 0, nextAttemptAt: 0, firstSeenAt: now - 60_000 }] },
  ])
  const handed = []
  try {
    const result = await flushStoredJournal({
      store, sessionID: "drain-a11-session", options: DRAIN_OPTIONS,
      runKin: async (text) => {
        handed.push(text)
        return { status: "skipped", exit: null, durationMs: 0, staged: null }
      },
      now,
    })
    assert.equal(handed.length, 1,
      `criterion A11: a lock-busy kin result must stop the pass, so exactly one kin call may run (kin calls=${handed.length})`)
    assert.ok(handed[0]?.includes(skippedBody),
      `premise: the one kin call must be the seeded first chunk, or the skip assertions below prove nothing (handed=${JSON.stringify(handed)})`)
    assert.equal(result.skipped, true,
      `criterion A11: a lock-busy kin result must be reported as skipped: true (got ${JSON.stringify(result.skipped)})`)
    assert.equal(result.failed, false,
      `criterion A11: lock contention is not the chunk's failure, so failed must stay false (got ${JSON.stringify(result.failed)})`)
    const journal = await store.read("drain-a11-session")
    const chunk = journal.messages[0].chunks[0]
    assert.equal(chunk.state, "pending",
      `criterion A11: a chunk whose kin run hit the lock must stay pending, never reach the terminal "unparseable" that stateAfter gives a non-failure with no staged count (found ${chunk.state})`)
    assert.equal(chunk.attempts, 0,
      `criterion A11: a lock-busy kin result must revert the attempt it took (attempts=${chunk.attempts})`)
    assert.ok(!chunk.nextAttemptAt,
      `criterion A11: a skip earns no penalty, so nextAttemptAt must stay unset (found ${JSON.stringify(chunk.nextAttemptAt)})`)
    assert.ok(!("lastError" in chunk),
      `criterion A11: a lock-busy kin result is not the chunk's error, so it must not gain lastError (found ${JSON.stringify(chunk.lastError)})`)
    const later = journal.messages[1].chunks[0]
    assert.equal(later.state, "pending",
      `criterion A11: no chunk after a lock-busy skip may be attempted (found ${later.state})`)
    assert.equal(later.attempts, 0,
      `criterion A11: no chunk after a lock-busy skip may gain an attempt (attempts=${later.attempts})`)
    assert.equal(chunkFields(later), "attempts,body,firstSeenAt,nextAttemptAt,state",
      `criterion A11: the chunk after a lock-busy skip must be untouched (fields=${chunkFields(later)})`)

    // Part 2: the drain must stop on a skip too, so the second journal is never
    // attempted. Without flushStoredJournal returning skipped, the result.skipped
    // break in drainStoredJournals is dead code and this drain walks into journal B.
    const drainStore = createJournalStore(sharedStateHome, "/repo-drain-a11-drain")
    const first = await foreignJournal(drainStore, "drain-a11-drain-a", "drain-a11-drain-a", 1)
    const second = await foreignJournal(drainStore, "drain-a11-drain-b", "drain-a11-drain-b", 1)
    // Oldest-first ordering: journal A must be the one the drain reaches first.
    const atA = new Date(1_700_000_000_000)
    await utimes(first.file, atA, atA)
    const atB = new Date(1_700_000_001_000)
    await utimes(second.file, atB, atB)
    const drainCalls = []
    assert.ok(await waitFor(async () => (await drainStore.list({ includeLive: true })).length === 2, 100, 5),
      `premise: both seeded journals must be listable in ${drainStore.dir}`)
    await requireDrain()({
      store: drainStore, options: DRAIN_OPTIONS,
      runKin: async (text) => {
        drainCalls.push(text)
        return { status: "skipped", exit: null, durationMs: 0, staged: null }
      },
      enqueue: (_sessionID, task) => task(),
      now,
    })
    assert.equal(drainCalls.filter((text) => first.bodies.some((body) => text.includes(body))).length, 1,
      `premise: the drain must reach journal A's chunk before its absence from journal B can prove anything (journal A kin calls=${drainCalls.filter((text) => first.bodies.some((body) => text.includes(body))).length})`)
    assert.equal(drainCalls.filter((text) => second.bodies.some((body) => text.includes(body))).length, 0,
      `criterion A11: drainStoredJournals must stop on a skipped result, so no chunk from the second journal is attempted (journal B kin calls=${drainCalls.filter((text) => second.bodies.some((body) => text.includes(body))).length})`)
    const secondJournal = await drainStore.read(second.sessionID)
    const secondChunk = secondJournal.messages[0].chunks[0]
    assert.equal(secondChunk.state, "pending",
      `criterion A11: the second journal's chunk must stay pending after a drain that stopped on a skip (found ${secondChunk.state})`)
    assert.equal(secondChunk.attempts, 0,
      `criterion A11: the second journal's chunk must not be attempted after a drain that stopped on a skip (attempts=${secondChunk.attempts})`)
  } finally {
    resetKinLockForTests()
  }
})

test("A13 each capture pass names itself in its deferral line", async () => {
  // Final design: the deferral line stays at its source — flushJournal/flushStoredJournal
  // emit exactly one "capture deferred for session <id>; <passName> busy after N chunk(s)"
  // and each caller passes its own pass name (capture forwards it, sweepOnce passes
  // "startup sweep", captureIdleSession "idle flush", drainStoredJournals "journal drain").
  // Falsifiers: case 1 fails on the emitted string if the drain's line is unlabelled
  // ("machine busy"), names another pass, or doubles (an extra caller-side line beside the
  // source line). Case 2 fails if sweepOnce does not hand "startup sweep" to ctx.capture as
  // its fourth argument — a stubbed capture cannot produce the inner warn, so the wiring is
  // what is pinned. Case 3 fails if the idle pass's source line is unlabelled or absent: it
  // makes the machine go busy mid-pass (a fresh .last-idle heartbeat lands between kin
  // calls) and asserts the single "idle flush busy" warn. Red if any pass logs two lines or
  // none (assert.equal on captured counts, not some() matches, so silence cannot pass).
  const PASS_NAMES = ["startup sweep", "idle flush", "journal drain"]
  const realWarn = console.warn

  // Case 1 — journal drain: drainStoredJournals over a foreign journal whose kin run
  // succeeds but whose quietCheck reports the machine busy after zero chunks.
  const drainRoot = await mkdtemp(join(tempRoot, "kindex-a13-drain-state-"))
  const drainStore = createJournalStore(drainRoot, "/repo-a13-drain")
  const seeded = await foreignJournal(drainStore, "drain-a13-journal", "drain-a13-journal", 1)
  let drainWarns = []
  console.warn = (...args) => drainWarns.push(args.map(String).join(" "))
  try {
    await requireDrain()({
      store: drainStore, options: DRAIN_OPTIONS,
      runKin: async () => ({ status: "success", stdout: "staged" }),
      enqueue: (_id, task) => task(),
      quietCheck: async () => false,
    })
  } finally {
    console.warn = realWarn
  }
  assert.equal(drainWarns.length, 1,
    `criterion A13: the journal drain must write exactly one deferral line for its deferred pass, not zero (an unlabelled or missing line) and not two (the old inner warn left in place) (warn lines=${JSON.stringify(drainWarns)})`)
  assert.ok(drainWarns[0].includes("capture deferred for session"),
    `criterion A13: the journal drain's deferral line must keep the "capture deferred for session" prefix (found ${JSON.stringify(drainWarns[0])})`)
  assert.ok(drainWarns[0].includes(seeded.sessionID),
    `criterion A13: the journal drain's deferral line must name the deferred session ${seeded.sessionID} (found ${JSON.stringify(drainWarns[0])})`)
  assert.ok(drainWarns[0].includes("journal drain busy"),
    `criterion A13: the journal drain's deferral line must name its pass exactly as "journal drain busy", not the old unlabelled "machine busy" (found ${JSON.stringify(drainWarns[0])})`)
  assert.ok(drainWarns[0].includes("0 chunk(s)"),
    `criterion A13: the journal drain's deferral line must report the attempted chunk count (found ${JSON.stringify(drainWarns[0])})`)
  assert.ok(!drainWarns[0].includes("machine busy"),
    `criterion A13: no pass may keep the old unlabelled "machine busy" wording (found ${JSON.stringify(drainWarns[0])})`)
  for (const other of PASS_NAMES.filter((name) => name !== "journal drain")) {
    assert.ok(!drainWarns[0].includes(other),
      `criterion A13: the journal drain's deferral line must name only its own pass, not "${other}" (found ${JSON.stringify(drainWarns[0])})`)
  }

  // Case 2 — startup sweep: the deferral line is emitted inside flushJournal, so a
  // stubbed ctx.capture cannot produce it; what is observable — and what this pins — is
  // that sweepOnce names its pass to ctx.capture's fourth argument. Fresh location
  // directory: sweptLocations dedupes per location for the life of the process, so a
  // reused one would make this a no-op.
  const sweepRoot = await mkdtemp(join(tempRoot, "kindex-a13-sweep-state-"))
  const sweepDirectory = await mkdtemp(join(tempRoot, "kindex-a13-sweep-probe-"))
  const sweepStore = createJournalStore(sweepRoot, sweepDirectory)
  const sweepSession = "sweep-a13-session"
  const sweepBody = "a13 startup sweep chunk deferred behind a busy machine"
  // Seeded via seedJournal, never store.write: liveSessions would hide it from list().
  await seedJournal(sweepStore, sweepSession, [{
    key: "a13-sweep-key", id: "u-a13-sweep", source: sweepBody, topic: "a13 sweep", captured: false,
    chunks: [{ body: sweepBody, state: "pending", attempts: 0, nextAttemptAt: 0, firstSeenAt: Date.now() }],
  }])
  let sweepSeen = null
  await sweepOnce({
    ctx: {
      options: { ...options, stateRoot: sweepRoot },
      location: { directory: sweepDirectory },
      signal: { aborted: false },
      capture: async (sessionID, includeRecent, lockWaitMs, passName) => {
        sweepSeen = { sessionID, includeRecent, passName }
        return { attempted: 0, failed: false }
      },
    },
    store: sweepStore,
  })
  assert.ok(sweepSeen,
    `criterion A13: the startup sweep must capture the seeded journal ${sweepSession}, or the passName assertions below prove nothing (capture calls=${JSON.stringify(sweepSeen)})`)
  assert.equal(sweepSeen.sessionID, sweepSession,
    `criterion A13: the startup sweep must capture the session it swept (${JSON.stringify(sweepSeen.sessionID)})`)
  assert.equal(sweepSeen.passName, "startup sweep",
    `criterion A13: sweepOnce must pass "startup sweep" as ctx.capture's fourth argument so the deferral line inside flushJournal names its pass — a sweep that fails to name its pass makes the log line indistinguishable from the idle flush (passName=${JSON.stringify(sweepSeen.passName)})`)
  for (const other of PASS_NAMES.filter((name) => name !== "startup sweep")) {
    assert.ok(sweepSeen.passName !== other,
      `criterion A13: the startup sweep must name only its own pass, not "${other}" (passName=${JSON.stringify(sweepSeen.passName)})`)
  }

  // Case 3 — idle flush: a deferral only happens when the machine becomes busy MID-PASS,
  // between kin calls (a fresh heartbeat before the pass starts just re-arms the timer).
  // So: install a fake Bun.spawn whose kin child's exited promise resolves after ~4x the
  // cooldown, push the idle event while the machine is quiet so the flush starts, and
  // while that first kin child is still running write a fresh .last-idle heartbeat via
  // heartbeatFile(stateRoot). flushJournal's between-calls quiet check then sees the busy
  // machine and emits the single labelled deferral line.
  const idleRoot = await mkdtemp(join(tempRoot, "kindex-a13-idle-state-"))
  const idleDirectory = join(root, "a13-idle-proj")
  const idleSession = "idle-a13-session"
  const idleCooldownMs = 100
  let idleFixture = null
  const idleGates = []
  const innerSpawn = spawnRecorder()
  globalThis.Bun = {
    spawn(args, spawnOptions) {
      if (!args.includes("compact-hook")) return innerSpawn.spawn(args, spawnOptions)
      // The kin child's exited promise settles on a ~4x-cooldown timer, so the pass is
      // still mid-flight when the heartbeat lands and the between-calls quiet check runs
      // well after it. Gates also let finally release the child early if an assertion
      // throws before the timer fires.
      let settle
      const exited = new Promise((resolve) => {
        settle = () => resolve(0)
        setTimeout(settle, 4 * idleCooldownMs)
      })
      idleGates.push(() => settle())
      return {
        stdout: readableStream("# Kindex: staged 1"),
        stderr: readableStream(""),
        exited,
        kill() {},
      }
    },
  }
  const idleWarns = []
  console.warn = (...args) => idleWarns.push(args.map(String).join(" "))
  try {
    idleFixture = await idleCooldownFixture({
      moduleUrl: `../plugins/kindex-compaction/index.js?instance=a13-idle`,
      stateRoot: idleRoot, directory: idleDirectory, workspaceID: "ws-a13-idle",
      // Two captured turns, therefore at least two chunks: flushJournal consults the
      // quiet gate before each chunk, so a single-chunk session finishes its only chunk
      // and exits normally without ever consulting the gate a second time — no mid-pass
      // deferral is possible. Distinct texts so both turns are captured separately.
      sessionID: idleSession,
      messages: [
        userMessage("u1", "a13 idle flush mid-pass deferral"),
        userMessage("u2", "a13 idle flush second chunk for the mid-pass check"),
      ],
      idleCooldownMs,
    })
    idleFixture.feed.push(idleEvent(idleSession, idleDirectory, "ws-a13-idle"))
    // Premise: the pass must actually start — the first kin child must be running —
    // before the heartbeat lands, otherwise no mid-pass deferral can occur.
    const started = await waitFor(async () => idleGates.length > 0, 2_000, 10)
    assert.equal(started, true,
      `criterion A13 premise: the idle flush must start its kin child while the machine is quiet, or the mid-pass heartbeat below cannot defer anything (warn lines=${JSON.stringify(idleWarns)})`)
    await mkdir(dirname(heartbeatFile(idleRoot)), { recursive: true })
    await writeFile(heartbeatFile(idleRoot), String(Date.now()))
    // The heartbeat must be observable before the second chunk's quiet check runs, so
    // wait for the first child to settle first. Its exited promise is still gated (it
    // settles on its own ~400ms timer, 4x the 100ms cooldown), so release it explicitly;
    // that puts the between-calls check well after the fresh heartbeat has landed.
    while (idleGates.length) idleGates.shift()()
    const firstSettled = await waitFor(async () => innerSpawn.length >= 2 ||
      idleWarns.some((line) => line.includes("capture deferred for session")), 2_000, 10)
    assert.equal(firstSettled, true,
      `criterion A13 premise: the first chunk must finish so the second chunk's quiet check runs after the heartbeat (warn lines=${JSON.stringify(idleWarns)})`)
    const deferred = await waitFor(async () =>
      idleWarns.some((line) => line.includes("capture deferred for session") && line.includes("idle flush busy")), 2_000, 10)
    assert.equal(deferred, true,
      `criterion A13: an idle flush whose machine goes busy mid-pass must write a deferral line naming itself — a pass that cannot name itself is indistinguishable from the startup sweep in the log (warn lines=${JSON.stringify(idleWarns)})`)
    // Let the deferred pass finish before counting: a re-armed timer whose child is still
    // gated could otherwise append its own deferral line after this test returns. With two
    // captured turns, a quiet re-arm can spawn a second pass, so release every child and
    // wait long enough for a re-armed cooldown flush to run and settle before counting.
    while (idleGates.length) idleGates.shift()()
    await sleep(6 * idleCooldownMs)
    while (idleGates.length) {
      idleGates.shift()()
      await sleep(4 * idleCooldownMs)
    }
    assert.equal(idleWarns.filter((line) => line.includes("capture deferred for session")).length, 1,
      `criterion A13: the idle flush must write exactly one deferral line for its deferred pass, not two (an extra caller-side line beside the source line) (warn lines=${JSON.stringify(idleWarns)})`)
    const line = idleWarns.find((l) => l.includes("capture deferred for session"))
    assert.ok(line.includes(idleSession),
      `criterion A13: the idle flush's deferral line must name the deferred session ${idleSession} (found ${JSON.stringify(line)})`)
    assert.ok(!line.includes("machine busy"),
      `criterion A13: no pass may keep the old unlabelled "machine busy" wording (found ${JSON.stringify(line)})`)
    for (const other of PASS_NAMES.filter((name) => name !== "idle flush")) {
      assert.ok(!line.includes(other),
        `criterion A13: the idle flush's deferral line must name only its own pass, not "${other}" (found ${JSON.stringify(line)})`)
    }
  } finally {
    console.warn = realWarn
    // An unsettled kin child poisons every later test (module-scope kinChain), so release
    // every gated exited promise before anything else can throw past it.
    while (idleGates.length) idleGates.shift()()
    try { await idleFixture?.cleanup() } catch {}
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

test("A14 the journal drain reports what it attempted", async () => {
  // The drain's only other output is its deferral line, so a pass that cleared a backlog
  // wrote nothing at all and was indistinguishable in the log from a pass that never
  // started. Falsifiers: case 1 fails if a pass that attempted 4 chunks across 2 journals
  // writes no summary line, writes it more than once, or miscounts N or M (an M taken from
  // journals scanned rather than journals attempted, or an N taken from chunks found
  // rather than attempted). Case 2 fails if a pass that attempted nothing logs a summary
  // anyway — a line that also appears on an empty run is no longer a "something happened"
  // signal. Both cases assert on captured console.warn counts, not some() matches, so
  // silence cannot pass case 1 and extra lines cannot pass case 2.
  const realWarn = console.warn

  // Case 1 — work done: two foreign journals, two due chunks each, machine always quiet.
  const workRoot = await mkdtemp(join(tempRoot, "kindex-a14-work-state-"))
  const workStore = createJournalStore(workRoot, "/repo-a14-work")
  await foreignJournal(workStore, "drain-a14-work-a", "drain-a14-work-a", 2)
  await foreignJournal(workStore, "drain-a14-work-b", "drain-a14-work-b", 2)
  const workWarns = []
  let workResult
  console.warn = (...args) => workWarns.push(args.map(String).join(" "))
  try {
    assert.ok(await waitFor(async () => (await workStore.list({ includeLive: true })).length === 2, 100, 5),
      `criterion A14 premise: both seeded journals must be listable in ${workStore.dir}, or the drain can attempt nothing`)
    workResult = await requireDrain()({
      store: workStore, options: DRAIN_OPTIONS,
      runKin: async () => ({ status: "success", stdout: "# Kindex: staged 1", exit: 0, durationMs: 10, staged: 1 }),
      enqueue: (_id, task) => task(),
    })
  } finally {
    console.warn = realWarn
    resetKinLockForTests()
  }
  assert.equal(workResult.attempted, 4,
    `criterion A14 premise: the drain must attempt all four seeded chunks, or the summary line below proves nothing (attempted=${workResult.attempted})`)
  assert.equal(workWarns.filter((line) => line.includes("journal drain attempted")).length, 1,
    `criterion A14: a drain pass that attempted 4 chunks must write exactly one summary line, not zero — a pass that did work but said nothing is indistinguishable from one that never started — and not two (summary lines=${JSON.stringify(workWarns)})`)
  assert.ok(workWarns.some((line) => line.includes("journal drain attempted 4 chunk(s) across 2 journal(s)")),
    `criterion A14: the summary line must report exactly "journal drain attempted 4 chunk(s) across 2 journal(s)" — 4 attempted chunks across the 2 journals that were attempted (warn lines=${JSON.stringify(workWarns)})`)

  // Case 2 — nothing to do: two journals whose only chunks are parked far in the future,
  // so the pass scans them, attempts nothing, and must stay silent.
  const parkedRoot = await mkdtemp(join(tempRoot, "kindex-a14-parked-state-"))
  const parkedStore = createJournalStore(parkedRoot, "/repo-a14-parked")
  const future = Date.now() + 365 * DAY_MS
  for (const tag of ["drain-a14-parked-a", "drain-a14-parked-b"]) {
    // seedJournal, never store.write: liveSessions would hide these from list().
    await seedJournal(parkedStore, tag, [{
      key: `${tag}-key`, id: `${tag}-msg`, source: `${tag} chunk parked in backoff`, topic: "a14 parked", captured: false,
      chunks: [{ body: `${tag} chunk parked in backoff, not due this pass`, state: "pending",
        attempts: 0, nextAttemptAt: future, firstSeenAt: Date.now() }],
    }])
  }
  const parkedWarns = []
  const parkedCalls = []
  let parkedResult
  console.warn = (...args) => parkedWarns.push(args.map(String).join(" "))
  try {
    assert.ok(await waitFor(async () => (await parkedStore.list({ includeLive: true })).length === 2, 100, 5),
      `criterion A14 premise: both backoff journals must be listable in ${parkedStore.dir}, or the silence below proves nothing`)
    parkedResult = await requireDrain()({
      store: parkedStore, options: DRAIN_OPTIONS,
      runKin: async (text) => {
        parkedCalls.push(text)
        return { status: "success", stdout: "# Kindex: staged 1", exit: 0, durationMs: 10, staged: 1 }
      },
      enqueue: (_id, task) => task(),
    })
  } finally {
    console.warn = realWarn
    resetKinLockForTests()
  }
  assert.equal(parkedResult.attempted, 0,
    `criterion A14: a pass whose only chunks are parked in backoff must attempt nothing (attempted=${parkedResult.attempted})`)
  assert.equal(parkedCalls.length, 0,
    `criterion A14 premise: no chunk may reach kin on this pass, or the silence asserted below is not a silence about an empty run (kin calls=${parkedCalls.length})`)
  assert.equal(parkedWarns.length, 0,
    `criterion A14: a drain pass that attempted nothing must write no summary line at all — a line that also appears on an empty run cannot serve as the "something happened" signal (warn lines=${JSON.stringify(parkedWarns)})`)
})

test("A15 a drain that stops early re-arms the idle timer", async () => {
  // Regression this catches: the idle timer is armed from exactly one place, the
  // session.execution.succeeded handler, and flushPendingIdle never re-arms it. So one idle
  // event buys exactly one capture pass, whether that pass drained everything, stopped at
  // its maxChunks budget, or deferred because the machine got busy. With 6 due chunks and
  // maxChunks 2 the backlog needs 3 passes to clear, and a machine left alone overnight
  // produces one idle event. Falsifier: after ONE pushed idle event, fewer than all 6
  // foreign chunks ever reach kin — the first pass stops at its 2-chunk budget and nothing
  // re-arms the timer, so the remaining 4 wait for an idle event that never comes. Today
  // the first premise passes and the criterion assert goes red at 2 of 6.
  //
  // Premise guards: exactly one event is ever pushed (the feed is the only event channel),
  // and the fixture's ctx.session.context throws for any sessionID other than its own, so a
  // drain that tried to read a live foreign session would spawn nothing at all. The foreign
  // bodies can therefore only arrive via the drain, and only after the single event.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-drain-a15-state-"))
  const directory = join(root, "drain-a15-proj")
  const ownSession = "drain-a15-own"
  const workspaceID = "ws-drain-a15"
  const ownMessage = "drain a15 own session idle capture, distinct from every foreign chunk body"
  let fixture = null
  try {
    const store = createJournalStore(stateRoot, directory)
    const foreignJournals = []
    for (const sessionID of ["drain-a15-foreign-a", "drain-a15-foreign-b"]) {
      foreignJournals.push(await foreignJournal(store, sessionID, sessionID, 3))
    }
    const foreignBodies = foreignJournals.flatMap((seeded) => seeded.bodies)
    assert.ok(await waitFor(async () => (await store.list({ includeLive: true })).length === 2, 100, 5),
      `criterion A15 premise: both seeded foreign journals must be listable in ${store.dir}, or the drain can attempt nothing`)

    fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=a15",
      stateRoot, directory, workspaceID, sessionID: ownSession,
      messages: [userMessage("u1", ownMessage)],
      idleCooldownMs: 60,
      extraOptions: { maxChunks: 2 },
    })
    // The one and only idle event this test ever produces.
    fixture.feed.push(idleEvent(ownSession, directory, workspaceID))

    // Premise: the single event's first pass really ran — foreign chunks reached kin —
    // otherwise a silent zero below would look like the early-stop bug.
    const firstPass = await waitFor(async () => kinCallsFor(fixture.spawned, foreignBodies).length >= 1, 3_000, 10)
    assert.equal(firstPass, true,
      `criterion A15 premise: the single idle event must at least start a drain pass that attempts foreign chunks, or the count below proves nothing (foreign kin calls=${kinCallsFor(fixture.spawned, foreignBodies).length}, all spawns=${fixture.spawned.map(({ args }) => args.join(" ")).join(" | ")})`)

    // One event only: the feed.push above is the sole event this test produces, and the
    // foreign bodies can only arrive via the drain — the fixture session's own capture
    // carries ownMessage and nothing else. Pinning it at one also catches a re-arm that
    // re-ran the live-session capture instead of continuing the drain.
    assert.equal(kinCallsFor(fixture.spawned, [ownMessage]).length, 1,
      `criterion A15 premise: exactly one idle event must produce exactly one own-session capture — a second one means something re-ran the live capture rather than the drain (own kin calls=${kinCallsFor(fixture.spawned, [ownMessage]).length})`)

    // The criterion: with no further event, the early-stopping pass must have re-armed the
    // timer so successive quiet windows continue the drain until all 6 chunks are attempted.
    const drained = await waitFor(async () => kinCallsFor(fixture.spawned, foreignBodies).length >= 6, 3_000, 10)
    assert.equal(drained, true,
      `criterion A15: a drain pass that stops at its maxChunks budget must re-arm the idle timer so the next quiet window continues the drain without any new idle event — with one idle event buying one pass, only maxChunks (2) chunks are ever attempted and the other 4 wait for an idle event a quiet machine never produces (foreign kin calls=${kinCallsFor(fixture.spawned, foreignBodies).length} of ${foreignBodies.length})`)
    assert.equal(kinCallsFor(fixture.spawned, foreignBodies).length, 6,
      `criterion A15: exactly the 6 seeded foreign chunks may reach kin on this one event (foreign kin calls=${kinCallsFor(fixture.spawned, foreignBodies).length})`)

    // Case 2 — the last journal in the backlog exhausts the budget. The drain's
    // incomplete flag is set by a top-of-loop budget check, which needs a NEXT journal
    // to iterate onto. With one journal holding 5 due chunks and limit 2, that journal
    // is the only one the loop examines: flushStoredJournal stops because attempted
    // reached its maxChunks, the loop then ends normally, and an implementation whose
    // only incomplete signal is the top-of-loop check reports incomplete false.
    // Falsifier: result.incomplete === false here — the pass that exhausted the budget
    // on the last journal does not re-arm, so as a backlog drains down to one journal
    // (the normal case) its remaining chunks wait for an idle event a quiet machine
    // never produces. Direct requireDrain call: runKin is injected, so no fixture and no
    // spawn fake; the result object is the channel the idle flush reads.
    const singleRoot = await mkdtemp(join(tempRoot, "kindex-a15-single-state-"))
    const singleStore = createJournalStore(singleRoot, "/repo-a15-single")
    await foreignJournal(singleStore, "drain-a15-single", "drain-a15-single", 5)
    let singleResult
    try {
      assert.ok(await waitFor(async () => (await singleStore.list({ includeLive: true })).length === 1, 100, 5),
        `criterion A15 premise: the single seeded journal must be listable in ${singleStore.dir}, or the drain can attempt nothing`)
      singleResult = await requireDrain()({
        store: singleStore, options: DRAIN_OPTIONS,
        runKin: async () => ({ status: "success", stdout: "# Kindex: staged 1", exit: 0, durationMs: 10, staged: 1 }),
        enqueue: (_id, task) => task(),
        limit: 2,
      })
    } finally {
      resetKinLockForTests()
    }
    assert.equal(singleResult.attempted, 2,
      `criterion A15 premise: the single-journal pass must attempt exactly its 2-chunk budget, or the incomplete flag below is not a budget-exhaustion signal (attempted=${singleResult.attempted})`)
    assert.equal(singleResult.incomplete, true,
      `criterion A15: when the last journal in the backlog exhausts the pass budget, drainStoredJournals must still report incomplete: true so the pass re-arms — an implementation that only sets incomplete at the top of the loop misses this, and the remaining chunks wait for an idle event that a quiet machine never produces (attempted=${singleResult.attempted}, incomplete=${singleResult.incomplete})`)

    // Case 3 — the pass whose session capture FAILED also re-arms. A failed capture puts the
    // chunk back to pending with an exponential backoff (nextAttemptAt = now + 2s on the first
    // attempt) and the drain skips that session for the rest of the pass, so the pass ends with
    // nothing else due. Without a re-arm the chunk waits for a NEW idle event: the same stall
    // cases 1 and 2 pin, reached by a different exit. A kin child that fails because the model
    // server was briefly down should be retried on the next quiet window, not the next keystroke.
    // Falsifier: after ONE pushed idle event, fewer than 2 compact-hook attempts ever happen —
    // the first fails, nothing re-arms, and the second never runs.
    //
    // Premise guards: exactly one event is ever pushed, and the always-failing fake Bun is
    // installed BEFORE the fixture so the fixture wraps it and still records into its own
    // fixture.spawned. The own-session capture is the only capture this session can make (the
    // fixture's ctx.session.context throws for any other sessionID), so both attempts can only
    // be the retry of this one chunk.
    const failStateRoot = await mkdtemp(join(tempRoot, "kindex-drain-a15-fail-state-"))
    const failDirectory = join(root, "drain-a15-fail-proj")
    const failSession = "drain-a15-fail-own"
    const failMessage = "drain a15 failed capture retry, distinct from every other case body"
    let failFixture = null
    try {
      globalThis.Bun = {
        spawn() {
          return {
            stdout: readableStream(""),
            stderr: readableStream("boom"),
            exited: Promise.resolve(1),
            kill() {},
          }
        },
      }
      failFixture = await idleCooldownFixture({
        moduleUrl: "../plugins/kindex-compaction/index.js?instance=a15-fail",
        stateRoot: failStateRoot, directory: failDirectory,
        workspaceID: "ws-drain-a15-fail", sessionID: failSession,
        messages: [userMessage("u1", failMessage)],
        idleCooldownMs: 2_500,
      })
      // The one and only idle event this case ever produces.
      failFixture.feed.push(idleEvent(failSession, failDirectory, "ws-drain-a15-fail"))

      const attempts = () => compactHookCalls(failFixture.spawned)
      // Timing chain: the first pass runs one cooldown (~2.5s) after the event and fails; the
      // chunk backs off ~2s; the re-armed timer fires one cooldown later (~2.5s), by which time
      // the backoff has expired, so the retry happens with no further idle event. The cooldown
      // must stay LONGER than the first backoff, because a pass that finds nothing due
      // deliberately does not re-arm. The 2000 x 10ms waitFor budget covers the ~5s chain.
      const retried = await waitFor(async () => attempts() >= 2, 2_000, 10)
      assert.ok(attempts() >= 1,
        `criterion A15 premise: the single idle event must at least attempt the capture once, or the retry count below is a silent zero (compact-hook attempts=${attempts()}, all spawns=${failFixture.spawned.map(({ args }) => args.join(" ")).join(" | ")})`)
      assert.equal(retried, true,
        `criterion A15: a drain pass whose session capture failed must re-arm the idle timer so the chunk is retried once its backoff expires — with one idle event buying one pass, the failed chunk stays pending until a new idle event arrives, and a quiet machine never produces one (compact-hook attempts=${attempts()})`)
    } finally {
      try { await failFixture?.cleanup() } catch {}
      resetKinLockForTests()
      delete globalThis.Bun
    }

    // Case 4 — the negative direction: a pass that drains everything must report nothing
    // left. flushPendingIdle re-arms the idle timer if and only if the drain's incomplete
    // flag is true, so incomplete === false after a full drain is the falsifiable form of
    // "a pass that finishes all due work does not re-arm". Cases 1-3 pin the positive
    // direction only; nothing pins the negative. Falsifier: make incomplete unconditionally
    // true and this case goes red — every quiet window would then run a capture pass on a
    // machine with an empty backlog, forever.
    // Direct requireDrain call: runKin is injected, so no fixture and no spawn fake. limit
    // 16 exceeds the 3 due chunks, so the budget cannot be what stops the loop.
    const fullStateRoot = await mkdtemp(join(tempRoot, "kindex-drain-a15-full-state-"))
    const fullStore = createJournalStore(fullStateRoot, join(root, "drain-a15-full-proj"))
    let fullResult
    try {
      await foreignJournal(fullStore, "drain-a15-full", "drain-a15-full", 3)
      assert.ok(await waitFor(async () => (await fullStore.list({ includeLive: true })).length === 1, 100, 5),
        `criterion A15 premise: the seeded journal must be listable in ${fullStore.dir}, or the drain can attempt nothing`)
      fullResult = await requireDrain()({
        store: fullStore, options: DRAIN_OPTIONS,
        runKin: async () => ({ status: "success", stdout: "# Kindex: staged 1", exit: 0, durationMs: 10, staged: 1 }),
        enqueue: (_id, task) => task(),
        limit: 16,
      })
    } finally {
      resetKinLockForTests()
    }
    assert.equal(fullResult.attempted, 3,
      `criterion A15 premise: the pass must attempt all 3 seeded chunks, or incomplete=false below could just mean a zero-work pass (attempted=${fullResult.attempted})`)
    assert.equal(fullResult.incomplete, false,
      `criterion A15: a drain pass that attempts every due chunk must report incomplete: false — the idle timer re-arms on exactly that flag, so reporting work remaining after an empty backlog means a capture pass every quiet window forever on an idle machine that has nothing to do (attempted=${fullResult.attempted}, incomplete=${fullResult.incomplete})`)
  } finally {
    try { await fixture?.cleanup() } catch {}
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

test("the log wait helper observes a late line and fails when none arrives", async () => {
  // Regression this catches: waitForLog is the oracle every converted log assertion depends
  // on, so it has to be falsifiable in both directions. Falsifier for half 1: replace the poll
  // with a single `lines.some(...)` check — the line is pushed by a macrotask after the call,
  // so a one-shot read sees an empty array and the positive assert goes red. Falsifier for
  // half 2: drop the assert.ok and return the filtered array — the call then resolves to [] and
  // assert.rejects goes red. Half 2 runs the helper's full default poll budget (~1s); that cost
  // is accepted rather than shrinking the budget through a parameter.
  const lines = []
  setTimeout(() => lines.push("a9-late-line-session finished the tail capture"), 20)
  const late = await waitForLog(lines, /a9-late-line-session/, "A9")
  assert.equal(late.length, 1,
    `criterion A9: waitForLog must return exactly the one line matching the pattern (matched=${JSON.stringify(late)})`)

  await assert.rejects(() => waitForLog([], /a-session-that-never-logs/, "A9"), /never logged/,
    "criterion A9: waitForLog must throw when the line never arrives, not return silently")
})

test("persist-on-compaction criterion 1: false mode journals the pre-compaction tail without capture", async () => {
  // Regression: false mode must schedule a pending journal snapshot without capture.
  // The falsifier is removing that scheduled write; the no-compact-hook assertion also
  // forbids an inline capture being used to make the journal appear. Mocked context-spawn
  // assertions are relaxed; real kin context was verified separately.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-persist-c1-state-"))
  const directory = join(root, "persist-c1-proj")
  const sessionID = "persist-c1-session"
  const tail = "pre-compaction tail criterion 1"
  const messages = [userMessage("u1", tail)]
  const spawned = spawnRecorder()
  let fixture
  try {
    fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=persist-c1",
      stateRoot, directory, workspaceID: "ws-persist-c1", sessionID, messages,
      idleCooldownMs: 0, captureOnIdle: false,
      extraOptions: { captureOnCompact: false },
    })
    await fixture.hooks.get("compaction")({ sessionID, system: [], messages: [] })
    const store = createJournalStore(stateRoot, directory)
    const persisted = await waitFor(async () =>
      (await store.read(sessionID)).messages.some((item) => item.source?.includes(tail)), 100, 5)
    assert.equal(persisted, true, "criterion 1: compaction must persist the pre-compaction tail")
    const item = (await store.read(sessionID)).messages.find((entry) => entry.source?.includes(tail))
    assert.ok(item.chunks.length > 0, "criterion 1: the persisted tail must have journal chunks")
    assert.ok(item.chunks.every((chunk) => chunk.state === "pending" && chunk.attempts === 0),
      "criterion 1: compaction persistence must leave new chunks pending and unattempted")
    assert.equal(compactHookCalls(spawned), 0,
      "criterion 1: captureOnCompact=false must not invoke kin compact-hook")
  } finally {
    await fixture?.cleanup()
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

test("persist-on-compaction criterion 2: false mode does not await an in-flight capture", async () => {
  // Regression: if compaction joins the per-session queue or awaits an active compact-hook
  // child, this hook call times out while the child is gated. Mocked context-spawn assertions
  // are relaxed; real kin context was verified separately.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-persist-c2-state-"))
  const directory = join(root, "persist-c2-proj")
  const sessionID = "persist-c2-session"
  const messages = [userMessage("u1", "active capture criterion 2")]
  let releaseKin
  const kinGate = new Promise((resolve) => { releaseKin = resolve })
  let markKinStarted
  const kinStarted = new Promise((resolve) => { markKinStarted = resolve })
  globalThis.Bun = {
    spawn(args) {
      if (args.includes("compact-hook")) {
        markKinStarted()
        return { stdout: readableStream(""), stderr: readableStream(""), exited: kinGate, kill() {} }
      }
      return { stdout: readableStream("context"), stderr: readableStream(""), exited: Promise.resolve(0), kill() {} }
    },
  }
  let fixture
  let hookCall
  try {
    fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=persist-c2",
      stateRoot, directory, workspaceID: "ws-persist-c2", sessionID, messages,
      idleCooldownMs: 0, captureOnIdle: true,
      extraOptions: { captureOnCompact: false, interactiveLockWaitMs: 100 },
    })
    fixture.feed.push(idleEvent(sessionID, directory, "ws-persist-c2"))
    await kinStarted
    hookCall = fixture.hooks.get("compaction")({ sessionID, system: [], messages: [] })
    hookCall.catch(() => {})
    const outcome = await Promise.race([
      hookCall.then(() => "hook"),
      sleep(1000).then(() => "timeout"),
    ])
    assert.equal(outcome, "hook",
      "criterion 2: compaction must return while another session capture is still in flight")
    assert.equal(compactHookCalls(fixture.spawned), 1,
      "criterion 2 premise: the gated capture must actually have started")
  } finally {
    releaseKin(0)
    hookCall?.catch(() => {})
    await sleep(20)
    await fixture?.cleanup()
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

test("persist-on-compaction criterion 3: repeated compaction preserves existing journal state", async () => {
  // Regression: a persist-only implementation that reuses the normal flush mutations will
  // abandon the old pending chunk, reset the aged inflight chunk, and collect the terminal
  // body/source. Red before implementation because no new tail is written; red after a naive
  // implementation if any seeded item changes or the second compaction duplicates chunks.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-persist-c3-state-"))
  const directory = join(root, "persist-c3-proj")
  const sessionID = "persist-c3-session"
  const spawned = spawnRecorder()
  let fixture
  try {
    fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=persist-c3",
      stateRoot, directory, workspaceID: "ws-persist-c3", sessionID,
      messages: [], idleCooldownMs: 0, captureOnIdle: false,
      extraOptions: {
        captureOnCompact: false, abandonAfterMs: 7 * DAY_MS,
        abandonAfterChunks: 256, compactChunkTimeoutMs: 1000,
      },
    })
    const store = createJournalStore(stateRoot, directory)
    const now = Date.now()
    await seedJournal(store, sessionID, [{
      key: "old-pending-key", id: "old-pending", source: "old pending source", topic: "old",
      chunks: [{ body: "old pending body", state: "pending", attempts: 1, nextAttemptAt: 0,
        firstSeenAt: now - 8 * DAY_MS }],
    }, {
      key: "old-inflight-key", id: "old-inflight", source: "old inflight source", topic: "old",
      chunks: [{ body: "old inflight body", state: "inflight", attempts: 1, nextAttemptAt: 0,
        lastAttemptAt: now - 10 * DAY_MS, firstSeenAt: now - 10 * DAY_MS }],
    }, {
      key: "old-terminal-key", id: "old-terminal", source: "old terminal source", topic: "old",
      chunks: [{ body: "old terminal body", state: "staged", attempts: 1, nextAttemptAt: 0 }],
    }])
    const before = await store.read(sessionID)
    const tail = "new pre-compaction tail criterion 3"
    fixture.ctx.session.context = async () => [userMessage("u-new", tail)]
    const hook = fixture.hooks.get("compaction")
    await hook({ sessionID, system: [], messages: [] })
    const firstPersisted = await waitFor(async () =>
      (await store.read(sessionID)).messages.some((item) => item.source?.includes(tail)), 100, 5)
    assert.equal(firstPersisted, true, "criterion 3 premise: the first compaction must persist a new tail")
    const first = await store.read(sessionID)
    const firstNew = first.messages.find((item) => item.source?.includes(tail))
    const firstChunkCount = firstNew.chunks.length

    await hook({ sessionID, system: [], messages: [] })
    await sleep(50)
    const after = await store.read(sessionID)
    const newItems = after.messages.filter((item) => item.source?.includes(tail))
    assert.equal(newItems.length, 1, "criterion 3: repeated compaction duplicated the snapshot message")
    assert.equal(newItems[0].chunks.length, firstChunkCount,
      "criterion 3: repeated compaction duplicated chunks")
    for (const item of before.messages) {
      assert.deepEqual(after.messages.find((entry) => entry.key === item.key), item,
        `criterion 3: existing ${item.id} chunk state, body, or source changed`)
    }
    assert.equal(compactHookCalls(spawned), 0,
      "criterion 3: persistence-only compaction must not capture existing chunks")
  } finally {
    await fixture?.cleanup()
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

test("persist-on-compaction criterion 4: persistence failure is logged without capture", async () => {
  // Regression: an unhandled persistence rejection can reject the compaction hook. The invalid
  // journal directory forces the persistence I/O path to fail while the sibling kin lock remains
  // usable. Red before implementation because no persistence error is logged; the mocked
  // context-injection assertion is relaxed; real kin context was verified separately.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-persist-c4-state-"))
  const directory = join(root, "persist-c4-proj")
  const sessionID = "persist-c4-session"
  const store = createJournalStore(stateRoot, directory)
  await mkdir(dirname(store.dir), { recursive: true })
  await writeFile(store.dir, "not a directory")
  const spawned = spawnRecorder()
  const lines = []
  const oldError = console.error
  const oldWarn = console.warn
  console.error = (...args) => lines.push(args.join(" "))
  console.warn = (...args) => lines.push(args.join(" "))
  let fixture
  try {
    fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=persist-c4",
      stateRoot, directory, workspaceID: "ws-persist-c4", sessionID,
      messages: [userMessage("u1", "context survives persistence failure")],
      idleCooldownMs: 0, captureOnIdle: false,
      extraOptions: { captureOnCompact: false },
    })
    const event = { sessionID, system: [], messages: [] }
    await fixture.hooks.get("compaction")(event)
    const logged = await waitFor(() => lines.some((line) =>
      line.includes(sessionID) && !line.includes("sweep skipped")), 100, 5)
    assert.equal(logged, true, "criterion 4: persistence failure must be caught and logged")
    assert.equal(compactHookCalls(spawned), 0,
      "criterion 4: a failed persistence write must not turn into a capture")
  } finally {
    await fixture?.cleanup()
    console.error = oldError
    console.warn = oldWarn
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

test("persist-on-compaction criterion 5 (deferred): later deletion/startup draining and disposal completion", {
  skip: "Deferred follow-up: the hanging cleanup test is not a landing gate; real-world disposal behavior is not yet verified.",
}, async () => {
  // Deferred: later deletion/startup draining and deletion/disposal completion remain
  // required follow-up work; real-world disposal behavior is not yet verified.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-persist-c5-state-"))
  const directory = join(root, "persist-c5-proj")
  const sessionID = "persist-c5-session"
  let releaseKin
  const kinGate = new Promise((resolve) => { releaseKin = resolve })
  let markKinStarted
  const kinStarted = new Promise((resolve) => { markKinStarted = resolve })
  globalThis.Bun = {
    spawn(args) {
      if (args.includes("compact-hook")) {
        markKinStarted()
        return { stdout: readableStream(""), stderr: readableStream(""), exited: kinGate, kill() {} }
      }
      return { stdout: readableStream("context"), stderr: readableStream(""), exited: Promise.resolve(0), kill() {} }
    },
  }
  let fixture
  let hookCall
  let cleanupDone = false
  const dispose = async () => {
    if (cleanupDone) return
    cleanupDone = true
    await fixture?.cleanup()
  }
  try {
    fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=persist-c5",
      stateRoot, directory, workspaceID: "ws-persist-c5", sessionID,
      messages: [userMessage("u-idle", "idle capture criterion 5")],
      idleCooldownMs: 0, captureOnIdle: true,
      extraOptions: { captureOnCompact: false, interactiveLockWaitMs: 100 },
    })
    const store = createJournalStore(stateRoot, directory)
    await seedJournal(store, sessionID, [{
      key: "sentinel-key", id: "sentinel", source: "sentinel source", topic: "sentinel",
      chunks: [{ body: "sentinel body", state: "pending", attempts: 0,
        nextAttemptAt: Date.now() + 3_600_000, firstSeenAt: Date.now() }],
    }])
    const journalFile = join(store.dir, `${createHash("sha256").update(sessionID).digest("hex")}.json`)
    fixture.feed.push(idleEvent(sessionID, directory, "ws-persist-c5"))
    await kinStarted
    const tail = "pre-compaction tail criterion 5"
    fixture.ctx.session.context = async () => [userMessage("u-tail", tail)]
    hookCall = fixture.hooks.get("compaction")({ sessionID, system: [], messages: [] })
    hookCall.catch(() => {})
    // Let the hook reach its persistence/context path while the capture remains gated.
    await sleep(150)
    await dispose()
    await access(journalFile)
    releaseKin(0)
    await hookCall
    const persisted = await waitFor(async () =>
      (await store.read(sessionID)).messages.some((item) => item.source?.includes(tail)), 100, 5)
    assert.equal(persisted, true,
      "criterion 5: disposal must not cancel the scheduled pre-compaction tail write")
    await access(journalFile)
  } finally {
    releaseKin(0)
    hookCall?.catch(() => {})
    await sleep(20)
    await dispose()
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

test("persist-on-compaction criterion 6: true mode still captures inline", async () => {
  // Keep-property: captureOnCompact=true must retain the existing inline compact-hook
  // capture. Red if the true branch is changed to persist-only or disabled.
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-persist-c6-state-"))
  const directory = join(root, "persist-c6-proj")
  const sessionID = "persist-c6-session"
  const spawned = spawnRecorder()
  let fixture
  try {
    fixture = await idleCooldownFixture({
      moduleUrl: "../plugins/kindex-compaction/index.js?instance=persist-c6",
      stateRoot, directory, workspaceID: "ws-persist-c6", sessionID,
      messages: [userMessage("u1", "inline capture criterion 6")],
      idleCooldownMs: 0, captureOnIdle: false,
      extraOptions: { captureOnCompact: true },
    })
    await fixture.hooks.get("compaction")({ sessionID, system: [], messages: [] })
    const captured = await waitFor(() => compactHookCalls(fixture.spawned) > 0, 100, 5)
    assert.equal(captured, true, "criterion 6: captureOnCompact=true must still invoke compact-hook")
    await waitForDrain(createJournalStore(stateRoot, directory), sessionID, "criterion 6 capture")
  } finally {
    await fixture?.cleanup()
    resetKinLockForTests()
    delete globalThis.Bun
  }
})

// ---------------------------------------------------------------------------
// Terminal-journal retention (ACCEPTANCE.md: kindex-compaction terminal-journal
// retention). Neither archiveTerminalJournals nor pruneArchive exists yet, so
// every test below fails at its premise assert rather than at a TypeError deep
// in the implementation — same harness pattern as drainStoredJournals above.
//
// Stores are built on private mkdtemp state roots: a store on sharedStateHome is
// visible to every other test's sweep, and these tests leave stale journals
// behind on purpose.
// ---------------------------------------------------------------------------

const archiveTerminalJournals = compactionPlugin.archiveTerminalJournals ?? null
const requireArchive = () => {
  assert.ok(archiveTerminalJournals,
    'criteria 2/5/6/7/8/9: plugins/kindex-compaction/index.js must export archiveTerminalJournals({ store, options, now }) — without it a terminal journal sits in the live journal dir forever, and the startup sweep re-reads it on every restart')
  return archiveTerminalJournals
}

const pruneArchive = compactionPlugin.pruneArchive ?? null
const requirePrune = () => {
  assert.ok(pruneArchive,
    'criteria 3/10: plugins/kindex-compaction/index.js must export pruneArchive({ options, now }) — without it the archive dir grows without bound')
  return pruneArchive
}

// The archive dir is a sibling of the store dir under the same project-hash
// subdirectory (createJournalStore, index.js:204: join(root, "opencode",
// "kindex-compaction", hash(projectKey))). Derive it from store.dir — the last
// component IS hash(projectKey) — so the tests cannot drift from the store's
// own project-key derivation.
const archiveDirFor = (store) => join(dirname(store.dir), "kindex-compaction-archive", basename(store.dir))
const archivedFileFor = (store, sessionID) =>
  join(archiveDirFor(store), `${createHash("sha256").update(sessionID).digest("hex")}.json`)

// Backdate a file's mtime, the same way the stale-sweep tests do (utimes pair).
const backdate = async (file, ageMs) => {
  const mtime = new Date(Date.now() - ageMs)
  await utimes(file, mtime, mtime)
}

// One terminal chunk (state "staged") — allChunksTerminal (index.js:171) is true
// only for a non-empty journal with no pending/inflight chunk.
const terminalMessages = (tag) => [{
  key: `${tag}-key`, id: `${tag}-msg`, source: `${tag} terminal capture`, topic: tag, captured: true,
  chunks: [{ body: `${tag} terminal chunk`, state: "staged", attempts: 1, nextAttemptAt: 0, firstSeenAt: 0 }],
}]

test("retention 1: an old terminal journal moves to the archive dir and leaves store.list", async () => {
  // Falsifier: archiveTerminalJournals never renames the file (or renames it outside
  // <stateRoot>/opencode/kindex-compaction-archive/<sha256(projectKey)>/), so either the
  // return count, the archive path, the gone-from-live-dir check, or store.list fails.
  const archiveTerminal = requireArchive()
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-retention-1-state-"))
  const projectDirectory = join(root, "retention-1-proj")
  const store = createJournalStore(stateRoot, projectDirectory)
  const sessionID = "retention-1-session"
  const file = await seedJournal(store, sessionID, terminalMessages("retention-1"))
  await backdate(file, 15 * DAY_MS)
  const now = Date.now()
  const archived = await archiveTerminal({
    store, options: { terminalJournalRetentionMs: 14 * DAY_MS }, now,
  })
  assert.equal(archived, 1,
    `criterion 2: one 15-day-old terminal journal must archive exactly one file (archived=${archived})`)
  assert.equal(await existsOnDisk(archivedFileFor(store, sessionID)), true,
    `criterion 2: the journal must land at ${archivedFileFor(store, sessionID)}`)
  assert.equal(await existsOnDisk(file), false,
    "criterion 2: after archiving, the journal must be gone from the live journal dir")
  const listed = await store.list()
  assert.equal(listed.some((entry) => entry.sessionID === sessionID), false,
    `criterion 2: store.list must no longer report the archived session (listed=${JSON.stringify(listed)})`)
})

test("retention 2: a journal with a pending chunk is never archived, however old", async () => {
  // Falsifier: the pass drops the allChunksTerminal check (or inverts it) and moves any
  // old file — the count, the untouched file, or the still-listed session goes red.
  const archiveTerminal = requireArchive()
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-retention-2-state-"))
  const projectDirectory = join(root, "retention-2-proj")
  const store = createJournalStore(stateRoot, projectDirectory)
  const sessionID = "retention-2-session"
  const messages = terminalMessages("retention-2")
  messages.push({
    key: "retention-2-pending", id: "retention-2-pmsg", source: "retention-2 still pending",
    topic: "retention-2", captured: false,
    chunks: [{ body: "retention-2 pending chunk", state: "pending", attempts: 0, nextAttemptAt: 0, firstSeenAt: 0 }],
  })
  const file = await seedJournal(store, sessionID, messages)
  await backdate(file, 15 * DAY_MS)
  const archived = await archiveTerminal({
    store, options: { terminalJournalRetentionMs: 14 * DAY_MS }, now: Date.now(),
  })
  assert.equal(archived, 0,
    `criterion 8: a journal with a pending chunk must never archive (archived=${archived})`)
  assert.equal(await existsOnDisk(file), true,
    "criterion 8: the pending-chunk journal must stay in the live journal dir")
  assert.equal(await existsOnDisk(archivedFileFor(store, sessionID)), false,
    "criterion 8: no archive copy may be created for a pending-chunk journal")
  const listed = await store.list()
  assert.equal(listed.some((entry) => entry.sessionID === sessionID), true,
    "criterion 8: the pending-chunk journal must still be visible to store.list")
})

test("retention 3: a journal with an inflight chunk is never archived, however old", async () => {
  // Falsifier: the terminal predicate checks only state === "pending", so an inflight
  // chunk counts as terminal and the file moves mid-flush.
  const archiveTerminal = requireArchive()
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-retention-3-state-"))
  const projectDirectory = join(root, "retention-3-proj")
  const store = createJournalStore(stateRoot, projectDirectory)
  const sessionID = "retention-3-session"
  const messages = terminalMessages("retention-3")
  messages.push({
    key: "retention-3-inflight", id: "retention-3-imsg", source: "retention-3 in flight",
    topic: "retention-3", captured: false,
    chunks: [{ body: "retention-3 inflight chunk", state: "inflight", attempts: 1, nextAttemptAt: 0, firstSeenAt: 0 }],
  })
  const file = await seedJournal(store, sessionID, messages)
  await backdate(file, 15 * DAY_MS)
  const archived = await archiveTerminal({
    store, options: { terminalJournalRetentionMs: 14 * DAY_MS }, now: Date.now(),
  })
  assert.equal(archived, 0,
    `criterion 8: a journal with an inflight chunk must never archive (archived=${archived})`)
  assert.equal(await existsOnDisk(file), true,
    "criterion 8: the inflight-chunk journal must stay in the live journal dir")
  assert.equal(await existsOnDisk(archivedFileFor(store, sessionID)), false,
    "criterion 8: no archive copy may be created for an inflight-chunk journal")
})

test("retention 4: a terminal journal inside the retention window stays put", async () => {
  // Falsifier: an off-by-one or inverted mtime comparison (mtimeMs >= instead of <)
  // archives the 13-day-old file.
  const archiveTerminal = requireArchive()
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-retention-4-state-"))
  const projectDirectory = join(root, "retention-4-proj")
  const store = createJournalStore(stateRoot, projectDirectory)
  const sessionID = "retention-4-session"
  const file = await seedJournal(store, sessionID, terminalMessages("retention-4"))
  await backdate(file, 13 * DAY_MS)
  const archived = await archiveTerminal({
    store, options: { terminalJournalRetentionMs: 14 * DAY_MS }, now: Date.now(),
  })
  assert.equal(archived, 0,
    `criterion 9: a 13-day-old terminal journal is inside the 14-day window (archived=${archived})`)
  assert.equal(await existsOnDisk(file), true,
    "criterion 9: a young terminal journal must stay in the live journal dir")
  assert.equal(await existsOnDisk(archivedFileFor(store, sessionID)), false,
    "criterion 9: no archive copy may be created for a young terminal journal")
})

test("retention 5: terminalJournalRetentionMs 0 disables archiving entirely", async () => {
  // Falsifier: a `retention || DEFAULT` fallback — 0 is falsy, so the default 14 days
  // silently re-enables archiving and the 15-day-old file moves.
  const archiveTerminal = requireArchive()
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-retention-5-state-"))
  const projectDirectory = join(root, "retention-5-proj")
  const store = createJournalStore(stateRoot, projectDirectory)
  const sessionID = "retention-5-session"
  const file = await seedJournal(store, sessionID, terminalMessages("retention-5"))
  await backdate(file, 15 * DAY_MS)
  const archived = await archiveTerminal({
    store, options: { terminalJournalRetentionMs: 0 }, now: Date.now(),
  })
  assert.equal(archived, 0,
    `criterion 6: retention 0 must disable archiving (archived=${archived})`)
  assert.equal(await existsOnDisk(file), true,
    "criterion 6: with archiving disabled the old terminal journal must stay in place")
  assert.equal(await existsOnDisk(archivedFileFor(store, sessionID)), false,
    "criterion 6: with archiving disabled no archive dir entry may appear")
})

test("retention 6: a corrupt old journal is left in place and does not abort the pass", async () => {
  // Falsifier: the pass lets store.read's "invalid journal" throw out of the loop (the
  // whole pass rejects), or treats an unparseable file as terminal and moves it.
  const archiveTerminal = requireArchive()
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-retention-6-state-"))
  const projectDirectory = join(root, "retention-6-proj")
  const store = createJournalStore(stateRoot, projectDirectory)
  const corruptID = "retention-6-corrupt"
  const terminalID = "retention-6-terminal"
  const corruptFile = join(store.dir, `${createHash("sha256").update(corruptID).digest("hex")}.json`)
  await mkdir(store.dir, { recursive: true, mode: 0o700 })
  await writeFile(corruptFile, "{ not json")
  await backdate(corruptFile, 15 * DAY_MS)
  const terminalFile = await seedJournal(store, terminalID, terminalMessages("retention-6"))
  await backdate(terminalFile, 15 * DAY_MS)
  const archived = await archiveTerminal({
    store, options: { terminalJournalRetentionMs: 14 * DAY_MS }, now: Date.now(),
  })
  assert.ok(archived >= 1,
    `criterion 7: a corrupt file must not abort the pass; the old terminal journal must still archive (archived=${archived})`)
  assert.equal(await existsOnDisk(corruptFile), true,
    "criterion 7: an unparseable journal file must be left in place")
  assert.equal(await existsOnDisk(terminalFile), false,
    "criterion 7: the old terminal journal must have been moved out of the live dir")
  assert.equal(await existsOnDisk(archivedFileFor(store, terminalID)), true,
    "criterion 7: the old terminal journal must have been moved into the archive dir")
})

test("retention 7: pruneArchive removes only archive files past archiveRetentionMs", async () => {
  // Falsifier: pruneArchive walks the LIVE journal dir instead of the archive dir,
  // removes files by mtime >= instead of <, or treats archiveRetentionMs 0 as
  // "prune everything" (the 0-disables falsifier is the second half of this test).
  // options.archiveRoot is the test seam for the private state root: without it,
  // prune resolves the real state root and never sees the seeded archive dir.
  const prune = requirePrune()
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-retention-7-state-"))
  const projectDirectory = join(root, "retention-7-proj")
  const store = createJournalStore(stateRoot, projectDirectory)
  const archiveDir = archiveDirFor(store)
  await mkdir(archiveDir, { recursive: true, mode: 0o700 })
  const oldID = "retention-7-old"
  const youngID = "retention-7-young"
  const oldFile = join(archiveDir, `${createHash("sha256").update(oldID).digest("hex")}.json`)
  const youngFile = join(archiveDir, `${createHash("sha256").update(youngID).digest("hex")}.json`)
  await writeFile(oldFile, JSON.stringify({ version: 1, messages: terminalMessages("retention-7-old"), session: oldID }))
  await writeFile(youngFile, JSON.stringify({ version: 1, messages: terminalMessages("retention-7-young"), session: youngID }))
  await backdate(oldFile, 91 * DAY_MS)
  const pruned = await prune({
    options: { archiveRetentionMs: 90 * DAY_MS, archiveRoot: archiveDir }, now: Date.now(),
  })
  assert.equal(await existsOnDisk(oldFile), false,
    `criterion 3: a 91-day-old archive file must be pruned with a 90-day window (pruned=${pruned})`)
  assert.equal(await existsOnDisk(youngFile), true,
    "criterion 3: an archive file inside the retention window must survive pruning")
  await prune({ options: { archiveRetentionMs: 0, archiveRoot: archiveDir }, now: Date.now() })
  assert.equal(await existsOnDisk(youngFile), true,
    "criterion 10: archiveRetentionMs 0 must disable pruning")
})

test("retention 8: sweepOnce and the idle flush both call archiveTerminalJournals, gated on retention > 0", async () => {
  // Source inspection (criterion 4): the wiring is asserted structurally because
  // executing it needs a full plugin setup. Falsifiers this catches: the archive call
  // missing from either path, placed before sweepOnce's capture loop (so a journal the
  // sweep is about to capture gets moved first), placed before drainStoredJournals in
  // flushPendingIdle, or called without the terminalJournalRetentionMs > 0 gate (which
  // makes retention 0 archive anyway).
  const source = await readFile(new URL("../plugins/kindex-compaction/index.js", import.meta.url), "utf8")
  const sweepBody = source.slice(
    source.indexOf("export const sweepOnce"),
    source.indexOf("const STAGED_LINE"))
  assert.ok(sweepBody.length > 0 && sweepBody !== source,
    "criterion 4: could not locate the sweepOnce function body in index.js")
  const captureLoop = sweepBody.indexOf("for (const { sessionID, mtimeMs } of journals)")
  const sweepArchive = sweepBody.search(/archiveTerminalJournals\s*\(/)
  assert.ok(captureLoop >= 0,
    "criterion 4: could not locate sweepOnce's capture loop in index.js")
  assert.ok(sweepArchive >= 0,
    "criterion 4: sweepOnce must call archiveTerminalJournals")
  assert.ok(sweepArchive > captureLoop,
    "criterion 4: sweepOnce must archive only after its capture loop, never before it")
  assert.ok(/terminalJournalRetentionMs\s*>\s*0/.test(sweepBody.slice(captureLoop, sweepArchive)),
    "criterion 4: sweepOnce's archive call must be gated on terminalJournalRetentionMs > 0")
  const flushBody = source.slice(
    source.indexOf("const flushPendingIdle = async () => {"),
    source.indexOf("const idleQuietThenFlush"))
  assert.ok(flushBody.length > 0 && flushBody !== source,
    "criterion 4: could not locate the flushPendingIdle function body in index.js")
  const drainCall = flushBody.indexOf("drainStoredJournals(")
  const flushArchive = flushBody.search(/archiveTerminalJournals\s*\(/)
  assert.ok(drainCall >= 0,
    "criterion 4: could not locate the drainStoredJournals call in flushPendingIdle")
  assert.ok(flushArchive >= 0,
    "criterion 4: the idle flush path must call archiveTerminalJournals")
  assert.ok(flushArchive > drainCall,
    "criterion 4: the idle flush must archive only after drainStoredJournals, never before it")
  assert.ok(/terminalJournalRetentionMs\s*>\s*0/.test(flushBody.slice(drainCall, flushArchive)),
    "criterion 4: the idle flush's archive call must be gated on terminalJournalRetentionMs > 0")
})

test("retention 9: the default window is 14 days at the second", async () => {
  // Falsifier: a default other than 1209600000 ms, or a boundary comparison that
  // includes the equality edge — the +1s journal must move and the -1s journal must not.
  const archiveTerminal = requireArchive()
  const stateRoot = await mkdtemp(join(tempRoot, "kindex-retention-9-state-"))
  const projectDirectory = join(root, "retention-9-proj")
  const store = createJournalStore(stateRoot, projectDirectory)
  const now = Date.now()
  const oldID = "retention-9-old"
  const youngID = "retention-9-young"
  const oldFile = await seedJournal(store, oldID, terminalMessages("retention-9-old"))
  const youngFile = await seedJournal(store, youngID, terminalMessages("retention-9-young"))
  const mtimeOld = new Date(now - (14 * DAY_MS + 1000))
  const mtimeYoung = new Date(now - (14 * DAY_MS - 1000))
  await utimes(oldFile, mtimeOld, mtimeOld)
  await utimes(youngFile, mtimeYoung, mtimeYoung)
  const archived = await archiveTerminal({ store, options: {}, now })
  assert.equal(archived, 1,
    `criterion 5: with default options, exactly the 14d+1s journal must archive (archived=${archived})`)
  assert.equal(await existsOnDisk(oldFile), false,
    "criterion 5: a journal at now-(14d+1s) must be archived by the default window")
  assert.equal(await existsOnDisk(archivedFileFor(store, oldID)), true,
    "criterion 5: the default-window archive must land in the archive dir")
  assert.equal(await existsOnDisk(youngFile), true,
    "criterion 5: a journal at now-(14d-1s) must be kept by the default window")
  assert.equal(await existsOnDisk(archivedFileFor(store, youngID)), false,
    "criterion 5: the default window must create no archive copy for the young journal")
})
