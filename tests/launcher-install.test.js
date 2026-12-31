import assert from "node:assert/strict"
import { access, constants, readFile, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

// Consistency guard for install.sh's launcher list. `install.sh` links every
// name in its `CMDS=(...)` array as `$REPO/bin/<name>` into ~/.local/bin with
// `ln -sf`, which succeeds even when the target does not exist: a name with no
// `bin/` counterpart becomes a dangling symlink in the user's bin that only
// fails when someone types the command. These checks parse install.sh as TEXT
// and stat bin/<name>; nothing here runs install.sh, so no link is created in
// the real user bin, and nothing runs a launcher.
//
// Deliberately out of scope: uninstall.sh (it removes links by reading each
// symlink's target, so it holds no list and cannot drift), a launcher count
// (the README no longer states one), and the reverse direction — bin/ carries
// internal scripts (capture-stats, kindex-nightly, main-model, render-profile,
// signet-selftest, wt-cleanup-weekly) that must stay unlinked.
//
// The repo root comes from this file's own location, so a copy of this test
// placed in <fixture>/tests/ judges <fixture> instead. That is how the guard
// was shown live: a fixture install.sh naming a launcher bin/ does not ship
// turns criterion 1 red with no change to production code.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..")

// The `CMDS=(...)` array as a list of names. install.sh declares it on one
// line; the parse tolerates line breaks and quotes so a reformat cannot hide a
// name from the check.
async function cmdsFromInstall() {
  const install = await readFile(join(repo, "install.sh"), "utf8")
  const match = install.match(/^CMDS=\(([^)]*)\)/m)
  assert.ok(match, "install.sh has no `CMDS=(...)` array declaration")
  const cmds = match[1].trim().split(/\s+/).filter(Boolean).map((n) => n.replace(/^["']|["']$/g, ""))
  assert.ok(cmds.length > 0, "install.sh's `CMDS=(...)` array is empty")
  return cmds
}

// --- Criterion 1: every CMDS name is a shipped, executable launcher ----------
test("criterion 1: every install.sh CMDS name exists as an executable file in bin/", async () => {
  // Falsifier: a name in CMDS with no `bin/<name>` file (ln -sf then leaves a
  // dangling ~/.local/bin symlink), or one whose file exists without any
  // executable bit, so the linked command is not runnable.
  const missing = []
  for (const name of await cmdsFromInstall()) {
    const path = join(repo, "bin", name)
    try {
      const info = await stat(path)
      if (!info.isFile()) {
        missing.push(`bin/${name} is not a regular file`)
      } else if (!(info.mode & 0o111)) {
        missing.push(`bin/${name} is not executable (mode ${info.mode.toString(8)})`)
      }
    } catch {
      missing.push(`bin/${name}`)
    }
  }
  assert.deepEqual(missing, [],
    `install.sh's CMDS names launcher(s) bin/ does not ship: ${missing.join(", ")} — ` +
      "ln -sf would create a dangling ~/.local/bin symlink for each")
})

test("criterion 1: every install.sh CMDS name passes an X_OK access check on bin/", async () => {
  // Falsifier: the same missing or non-executable launcher as criterion 1,
  // caught through the access(X_OK) syscall the shell itself uses to decide
  // whether a command is runnable, rather than through stat's mode bits.
  const unrunnable = []
  for (const name of await cmdsFromInstall()) {
    try {
      await access(join(repo, "bin", name), constants.X_OK)
    } catch {
      unrunnable.push(name)
    }
  }
  assert.deepEqual(unrunnable, [],
    `install.sh's CMDS names launcher(s) bin/ does not ship runably: ${unrunnable.join(", ")} — ` +
      "ln -sf would create a dangling ~/.local/bin symlink for each")
})

// --- Criterion 2: no duplicate name in CMDS ---------------------------------
test("criterion 2: install.sh's CMDS array contains no duplicate name", async () => {
  // Falsifier: a name listed twice, so the loop links it twice and the
  // "linked N launchers" count overstates what install.sh installed.
  const cmds = await cmdsFromInstall()
  const seen = new Set()
  const duplicates = []
  for (const name of cmds) {
    if (seen.has(name) && !duplicates.includes(name)) duplicates.push(name)
    seen.add(name)
  }
  assert.deepEqual(duplicates, [],
    `install.sh's CMDS array lists duplicate launcher name(s): ${duplicates.join(", ")}`)
})
