import assert from "node:assert/strict"
import { readFile, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

// Contract tests for the pointer-file launcher change: the 13 user-facing
// launchers in bin/ must stop running `nix build` on every invocation and
// instead read a recorded store path from $REPO/.nix-out/<pkg>, and the
// Makefile must own writing those pointers via a `nix-out` target wired into
// `init` and `update`. Every expected value is transcribed from the approved
// change's launcher-to-package map and flake package set, never read out of
// the launchers or the Makefile.
//
// All assertions are on file TEXT and file existence; nothing here runs nix,
// the launchers, or make.
//
// Red today (the change is unimplemented): every launcher still contains
// `nix build` and names no .nix-out pointer, the Makefile has no `nix-out`
// target, and .gitignore does not ignore .nix-out/.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..")

// Launcher name -> flake package whose store path the launcher reads from
// $REPO/.nix-out/<pkg>. opencoded is the caddy package (it also uses bin/opencode).
const LAUNCHER_PKG = [
  ["advocate", "advocate"],
  ["cf", "cf"],
  ["gitnexus", "gitnexus"],
  ["kin", "kindex"],
  ["kin-embed", "kin-embed"],
  ["kin-mcp", "kindex-mcp"],
  ["meditate", "meditate"],
  ["opencode", "opencode"],
  ["opencoded", "caddy"],
  ["pact", "pact"],
  ["signet-eval", "signet-eval"],
  ["sim", "sim"],
  ["splash", "splash"],
]

// The full flake package set the `nix-out` target must write a pointer for.
const FLAKE_PACKAGES = [
  "advocate", "caddy", "cf", "gitnexus", "kin-embed", "kindex", "kindex-mcp",
  "meditate", "opencode", "pact", "signet-eval", "sim", "splash",
]

// --- Each launcher: pointer file, no runtime nix build ----------------------
for (const [launcher, pkg] of LAUNCHER_PKG) {
  test(`launcher ${launcher}: exists, reads .nix-out/${pkg}, and never runs nix build`, async () => {
    // Regression this catches: red if any launcher regains a runtime `nix
    // build` (the slow per-invocation rebuild this change removes), drops its
    // .nix-out/<pkg> pointer reference, or is deleted.
    const path = join(repo, "bin", launcher)
    const info = await stat(path)
    assert.ok(info.isFile(), `bin/${launcher} is not a regular file`)
    const text = await readFile(path, "utf8")
    assert.doesNotMatch(text, /nix build/,
      `bin/${launcher} still runs nix build at runtime (it must read the ` +
      `.nix-out/${pkg} pointer instead)`)
    assert.ok(text.includes(`.nix-out/${pkg}`),
      `bin/${launcher} does not reference the .nix-out/${pkg} pointer file`)
  })
}

// --- Makefile: nix-out target covers every flake package --------------------
test("Makefile: a nix-out target writes a pointer for every flake package", async () => {
  // Regression this catches: red if the nix-out target is missing, or a new
  // flake package lacks a pointer in nix-out — that package's launcher would
  // then fail forever with a missing-pointer error the operator cannot fix by
  // running the documented rebuild.
  const makefile = await readFile(join(repo, "Makefile"), "utf8")
  const start = makefile.search(/^nix-out\s*:/m)
  assert.notEqual(start, -1, "the Makefile defines no `nix-out:` target")
  const rest = makefile.slice(start)
  const end = rest.search(/\n\S/)
  const recipe = end === -1 ? rest : rest.slice(0, end)
  // Match the quoted installable (".#<pkg>") the recipe writes, so a package
  // name that is a prefix of another (kindex vs kindex-mcp) cannot shadow.
  const missing = FLAKE_PACKAGES.filter((pkg) => !recipe.includes(`".#${pkg}"`))
  assert.deepEqual(missing, [],
    "the nix-out target's recipe does not cover every flake package; "
    + `missing pointer(s): ${missing.join(", ")}`)
})

test("Makefile: the nix-out target registers a GC root for every flake package's store path", async () => {
  // Regression this catches: a recipe that lets nix discard the reference it
  // just built (`nix build --no-link`, or printing the out-path without
  // `--out-link`) records a store path that is not a garbage-collection root,
  // so a store GC run under disk pressure silently collects a path the bin/
  // launchers still point at — the launcher prints to stderr, an empty stdout
  // reads as "no data", and nothing ever says the store path was collected.
  const makefile = await readFile(join(repo, "Makefile"), "utf8")
  const start = makefile.search(/^nix-out\s*:/m)
  assert.notEqual(start, -1, "the Makefile defines no `nix-out:` target")
  const rest = makefile.slice(start)
  const end = rest.search(/\n\S/)
  const recipe = end === -1 ? rest : rest.slice(0, end)
  assert.doesNotMatch(recipe, /--no-link/,
    "the nix-out recipe builds with --no-link, which creates no GC root, so "
    + "a disk-pressure store GC can collect a path a launcher points at")
  // The build that writes each .nix-out/<pkg> pointer must itself register
  // the root (`--out-link`), so the recorded path is the rooted path; rooting
  // some other build while the pointer build stays unrooted stays red.
  const unrooted = FLAKE_PACKAGES.filter((pkg) => {
    const line = recipe.split("\n").find((l) => l.includes(`".#${pkg}"`))
    return !line || !line.includes("--out-link") || !line.includes(`.nix-out/${pkg}`)
  })
  assert.deepEqual(unrooted, [],
    "the pointer build for these flake packages registers no GC root, so a "
    + "store GC can collect their recorded paths: " + unrooted.join(", "))
})

test("Makefile: init and update invoke nix-out so pointers are refreshed", async () => {
  // Regression this catches: red if `init` or `update` stops referencing
  // nix-out — after `nix flake update` or a fresh clone the recorded store
  // paths would go stale or never exist, and every launcher would fail.
  const makefile = await readFile(join(repo, "Makefile"), "utf8")
  for (const target of ["init", "update"]) {
    const start = makefile.search(new RegExp(`^${target}\\s*:`, "m"))
    assert.notEqual(start, -1, `the Makefile defines no \`${target}:\` target`)
    const rest = makefile.slice(start)
    const end = rest.search(/\n\S/)
    const body = end === -1 ? rest : rest.slice(0, end)
    assert.match(body, /\bnix-out\b/,
      `the \`${target}\` target does not invoke nix-out, so the .nix-out `
      + "pointers go stale or are never written")
  }
})

// --- .gitignore: pointer directory is not tracked ----------------------------
test(".gitignore ignores .nix-out/", async () => {
  // Regression this catches: red if .nix-out/ is not gitignored — machine-
  // specific store paths would show up as untracked noise and could be
  // committed, pinning one machine's nix store on every other checkout.
  const gitignore = await readFile(join(repo, ".gitignore"), "utf8")
  const entries = gitignore.split("\n").map((l) => l.trim()).filter(Boolean)
  assert.ok(entries.includes(".nix-out/"),
    ".gitignore does not contain a `.nix-out/` entry")
})
