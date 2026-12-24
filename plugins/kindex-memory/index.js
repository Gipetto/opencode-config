import { readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { Plugin } from "@opencode/plugin"

import { kinLockDirFor, tryKinFileLock } from "../kindex-compaction/index.js"

// ---------------------------------------------------------------- tunables

const POLICY_PATH =
  process.env.KINDEX_POLICY_PATH ||
  join(homedir(), ".config", "opencode", "kindex-policy.md")

const MAX_ORIENTATION_CHARS = 4000
const KIN_TIMEOUT_MS = 5000
const stateRootFor = (options) =>
  options?.stateRoot ||
  process.env.KINDEX_STATE_ROOT ||
  process.env.XDG_STATE_HOME ||
  join(globalThis.process.env.HOME || homedir(), ".local", "state")

// ----------------------------------------------------------------- policy

let policyCache = { mtimeMs: -1, text: "" }

function getPolicy() {
  try {
    const { mtimeMs } = statSync(POLICY_PATH)
    if (mtimeMs !== policyCache.mtimeMs) {
      policyCache = { mtimeMs, text: readFileSync(POLICY_PATH, "utf8").trim() }
    }
  } catch {
    policyCache = { mtimeMs: -1, text: "" }
  }
  return policyCache.text
}

// ---------------------------------------------------------------- helpers

async function safeRun(command, cwd, timeoutMs) {
  let process
  let timer
  let escalation
  let exited = false
  try {
    process = Bun.spawn(command, {
      cwd,
      env: { ...globalThis.process.env },
      stdout: "pipe",
      stderr: "ignore",
    })
    const clearEscalation = () => {
      exited = true
      clearTimeout(escalation)
    }
    process.exited.then(clearEscalation, clearEscalation)
    const timedOut = new Promise((resolve) => {
      timer = setTimeout(() => {
        process.kill()
        if (!exited) {
          escalation = setTimeout(() => {
            try { process.kill(9) } catch {}
          }, 1000)
        }
        resolve("")
      }, timeoutMs)
    })
    const output = process.stdout.text().catch(() => "")
    const result = await Promise.race([
      process.exited.then((code) => code === 0 ? output : ""),
      timedOut,
    ])
    return result
  } catch {
    return ""
  } finally {
    clearTimeout(timer)
  }
}

function truncate(text, max) {
  const trimmed = (text || "").trim()
  if (!trimmed) return ""
  return trimmed.length <= max
    ? trimmed
    : trimmed.slice(0, max) + "\n\n[...truncated]"
}

export default Plugin.define({
  id: "kindex-memory",
  async setup(ctx) {
    const cwd = ctx.location.project?.directory || ctx.location.directory
    let kinAvailable = false
    const ensureKin = async () => {
      if (!kinAvailable) {
        kinAvailable = Boolean((await safeRun(["kin", "--version"], cwd, KIN_TIMEOUT_MS)).trim())
      }
      return kinAvailable
    }
    await ensureKin()

    await ctx.session.hook("context", async (event) => {
      try {
        const policy = getPolicy()
        if (!policy) return
        event.system.push({ type: "text", text: policy })
      } catch {
      }
    })

    await ctx.session.hook("compaction", async (event) => {
      try {
        const policy = getPolicy()
        if (policy) event.system.push({ type: "text", text: policy })

        if (!(await ensureKin())) return

        // Skip rather than queue: orientation is opportunistic, and a second kin stream
        // would slow the capture that already holds the lock.
        const orientation = truncate(
          (await tryKinFileLock(kinLockDirFor(stateRootFor(ctx.options)), () => safeRun(["kin", "context"], cwd, KIN_TIMEOUT_MS))) ?? "",
          MAX_ORIENTATION_CHARS,
        )

        if (orientation) {
          // Not the system prompt: changing that discards the server's prompt cache.
          event.messages.push({
            role: "user",
            content: [{
              type: "text",
              text: "## Kindex orientation (regenerated at compaction)\n\n" + orientation,
            }],
          })
        }
      } catch {
      }
    })
  },
})
