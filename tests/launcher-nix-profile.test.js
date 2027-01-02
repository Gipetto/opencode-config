import assert from "node:assert/strict"
import { readFile, readdir, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

// Contract tests for the nix-profile install change: the flake exposes one
// `env` bundle package installed with `nix profile add .#env`, the bin/
// launchers exec the profile-installed binary at
// $HOME/.nix-profile/bin/<program>, and the whole .nix-out pointer layer
// (pointer files, the Makefile nix-out target, the .gitignore entry) is
// deleted. Every expected value is transcribed from ACCEPTANCE.md, never read
// out of the launchers, the Makefile, or flake.nix.
//
// All assertions are on file TEXT and file existence; nothing here runs nix,
// make, or the launchers.
//
// Red today (the change is unimplemented): flake.nix defines no `env`
// package, every launcher still reads a .nix-out pointer, the Makefile still
// has the nix-out target wired into init and update, and .gitignore still
// ignores .nix-out/.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..")

// Criterion 2: the 12 bundled flake packages that make up `.#env`.
const BUNDLE_PACKAGES = [
  "advocate", "caddy", "cf", "gitnexus", "kin-embed", "kindex", "meditate",
  "opencode", "pact", "signet-eval", "sim", "splash",
]

// Criterion 3: launcher -> the program it must exec from the nix profile.
// opencoded's own packaged binary is caddy; it starts opencode via
// bin/opencode, which itself execs the profile binary.
const LAUNCHER_PROGRAM = [
  ["advocate", "advocate"],
  ["cf", "cf"],
  ["gitnexus", "gitnexus"],
  ["kin", "kin"],
  ["kin-embed", "kin-embed"],
  ["kin-mcp", "kin-mcp"],
  ["meditate", "meditate"],
  ["opencode", "opencode"],
  ["opencoded", "caddy"],
  ["pact", "pact"],
  ["signet-eval", "signet-eval"],
  ["sim", "sim"],
  ["splash", "splash"],
]

// How a launcher could still "run nix": invoke the nix CLI at runtime.
const NIX_INVOCATION = /(?:^|[\s;&("`])nix\s+(?:build|run|exec|shell|develop|profile)\b/m

// A nix-identifier occurrence of `name` inside the env bundle: `kindex` must
// also match the bundle referencing the kindex derivation binding (e.g.
// `kindex-pkg`), while `sim` must not match inside `stdenvNoCC`.
function bundleMember(name) {
  return new RegExp(`(?<![-\\w'])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w'])`)
}

// The `env = ...;` binding in flake.nix, bounded by the next binding (or
// `in`) at the same or shallower indentation.
function envBlock(flake) {
  const lines = flake.split("\n")
  let start = -1
  let indent = 0
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^(\s*)env\s*=/)
    if (m) { start = i; indent = m[1].length; break }
  }
  assert.notEqual(start, -1,
    "flake.nix defines no `env` package, so `nix profile add .#env` (the "
    + "one-command install) cannot work")
  const body = []
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i]
    if (i > start && line.trim()) {
      const lineIndent = line.match(/^\s*/)[0].length
      if (lineIndent <= indent && (/^(?:in\b|[A-Za-z][A-Za-z0-9'-]*\s*=)/.test(line.trim()))) break
    }
    body.push(line)
  }
  return body.join("\n")
}

// A Makefile target body: from `name:` to the next line that starts at column 0.
function makeTarget(makefile, name) {
  const start = makefile.search(new RegExp(`^${name}\\s*[!:]=?\\s*`, "m"))
  assert.notEqual(start, -1, `the Makefile defines no \`${name}:\` target`)
  const rest = makefile.slice(start)
  const end = rest.search(/\n\S/)
  return end === -1 ? rest : rest.slice(0, end)
}

// --- Criterion 1+2: the flake's env bundle ---------------------------------

test("criterion 2: flake.nix defines an env bundle listing exactly the 12 bundled packages, without kindex-mcp", async () => {
  // Regression this catches: no `env` package (fresh machines cannot install
  // with one command), a package dropped from the bundle (its launcher execs
  // a binary that is not in the profile), or `kindex-mcp` added back (it
  // resolves to the identical store path as `kindex` and collides on kin,
  // kin-mcp, kindex-lite, kindex-remote at profile install time).
  const flake = await readFile(join(repo, "flake.nix"), "utf8")
  const block = envBlock(flake)
  const missing = BUNDLE_PACKAGES.filter((pkg) => !bundleMember(pkg).test(block))
  assert.deepEqual(missing, [],
    "the env bundle does not list every bundled package; missing: "
    + missing.join(", "))
  assert.doesNotMatch(block, bundleMember("kindex-mcp"),
    "the env bundle includes kindex-mcp, which resolves to the identical "
    + "store path as kindex and collides on kin, kin-mcp, kindex-lite, kindex-remote")
})

// --- Criterion 3: launchers exec profile binaries ---------------------------

for (const [launcher, program] of LAUNCHER_PROGRAM) {
  test(`criterion 3: launcher ${launcher} execs $HOME/.nix-profile/bin/${program}, never runs nix, never reads .nix-out`, async () => {
    // Regression this catches: red if bin/${launcher} regains a runtime `nix`
    // invocation, reads a .nix-out pointer file again, is deleted, or stops
    // naming its profile-installed program $HOME/.nix-profile/bin/${program}.
    const path = join(repo, "bin", launcher)
    const info = await stat(path)
    assert.ok(info.isFile(), `bin/${launcher} is not a regular file`)
    const text = await readFile(path, "utf8")
    assert.match(text, /\$\{?HOME\}?\/\.nix-profile\/bin\//,
      `bin/${launcher} does not reference the nix profile bin directory`)
    assert.match(text, new RegExp(
      `\\$\\{?HOME\\}?/\\.nix-profile/bin/${program}(?![\\w-])`.replace(/\//g, "\\/")),
      `bin/${launcher} does not name its profile-installed program `
      + `$HOME/.nix-profile/bin/${program}`)
    assert.doesNotMatch(text, /\.nix-out/,
      `bin/${launcher} still reads the .nix-out pointer layer (it must exec `
      + `the profile-installed binary instead)`)
    assert.doesNotMatch(text, NIX_INVOCATION,
      `bin/${launcher} runs the nix CLI at runtime (the profile owns installation)`)
  })
}

test("criterion 3+4: no bin/* script mentions .nix-out or invokes nix", async () => {
  // Regression this catches: any script under bin/ — including helpers the
  // launcher list above does not enumerate — still reading a .nix-out pointer
  // or shelling out to nix, resurrecting the pointer layer the change deletes.
  const names = await readdir(join(repo, "bin"))
  for (const name of names) {
    const text = await readFile(join(repo, "bin", name), "utf8")
    assert.doesNotMatch(text, /\.nix-out|nix-out/,
      `bin/${name} still references the .nix-out pointer layer`)
    assert.doesNotMatch(text, NIX_INVOCATION,
      `bin/${name} runs the nix CLI at runtime`)
  }
})

// --- Criterion 4: the pointer layer is deleted ------------------------------

test("criterion 4: the Makefile keeps no nix-out target and no .nix-out reference", async () => {
  // Regression this catches: the nix-out target (or its .PHONY entry or any
  // leftover .nix-out recipe line) surviving the deletion — a half-removed
  // pointer layer means two install mechanisms disagree about where the
  // binaries live, and the stale pointers GC-collect exactly like the outage.
  const makefile = await readFile(join(repo, "Makefile"), "utf8")
  assert.doesNotMatch(makefile, /nix-out/,
    "the Makefile still contains a nix-out target or .nix-out reference")
})

test("criterion 4: .gitignore no longer carries a .nix-out/ entry", async () => {
  // Regression this catches: a stale .nix-out/ entry hiding leftover pointer
  // files from `git status`, so the deleted layer is never noticed as residue.
  const gitignore = await readFile(join(repo, ".gitignore"), "utf8")
  const entries = gitignore.split("\n").map((l) => l.trim()).filter(Boolean)
  assert.ok(!entries.includes(".nix-out/"),
    ".gitignore still contains a `.nix-out/` entry")
})

// --- Criterion 6: make init / make update / OPS.md ---------------------------

test("criterion 6: the install path runs `nix profile add .#env`", async () => {
  // Regression this catches: `make init` reaching neither `nix profile add
  // .#env` nor `nix profile install .#env` (inline or via install.sh), so a
  // fresh machine runs init and ends up with no profile binaries and dead
  // launchers.
  const [makefile, install] = await Promise.all([
    readFile(join(repo, "Makefile"), "utf8"),
    readFile(join(repo, "install.sh"), "utf8"),
  ])
  assert.match(`${makefile}\n${install}`, /nix profile (?:add|install) \.#env\b/,
    "neither the Makefile nor install.sh runs `nix profile add .#env`, so "
    + "`make init` does not perform the one-command profile install")
})

test("criterion 6: update refreshes the pin then reinstalls the profile", async () => {
  // Regression this catches: `update` dropping `nix flake update` (pin never
  // refreshes) or dropping the reinstall step (the profile keeps serving the
  // old store paths after a bump, so `make update` silently changes nothing).
  const makefile = await readFile(join(repo, "Makefile"), "utf8")
  const body = makeTarget(makefile, "update")
  assert.match(body, /nix flake update/,
    "the `update` target no longer refreshes the pin with `nix flake update`")
  assert.match(body, /nix profile|install/,
    "the `update` target no longer reinstalls after bumping the pin, so the "
    + "profile keeps the pre-update binaries")
})

test("criterion 6: init and update no longer invoke nix-out", async () => {
  // Regression this catches: `init` or `update` still calling the deleted
  // nix-out target — make aborts on the unknown target, so a fresh clone or
  // a pin bump fails outright.
  const makefile = await readFile(join(repo, "Makefile"), "utf8")
  for (const target of ["init", "update"]) {
    const body = makeTarget(makefile, target)
    assert.doesNotMatch(body, /nix-out/,
      `the \`${target}\` target still invokes the deleted nix-out target`)
  }
})

test("criterion 6: OPS.md documents the profile install and refresh instead of make nix-out", async () => {
  // Regression this catches: OPS.md still telling the operator to run
  // `make nix-out` after a missing pointer or a pin bump — the documented
  // recovery step for a command that no longer exists.
  const ops = await readFile(join(repo, "OPS.md"), "utf8")
  assert.doesNotMatch(ops, /nix-out/,
    "OPS.md still documents make nix-out / the .nix-out pointer layer")
  assert.match(ops, /nix profile add \.#env/,
    "OPS.md does not document `nix profile add .#env` as the install step")
})

// --- Criterion 5: payload of the four real-payload launchers (keep tests) ---

for (const launcher of ["kin", "kin-mcp"]) {
  test(`criterion 5 (keep): ${launcher} still suppresses the embedder progress bar`, async () => {
    // Regression this catches: the rewrite to the profile path dropping the
    // HF_HUB_DISABLE_PROGRESS_BARS / TRANSFORMERS_VERBOSITY exports, so the
    // tqdm "Loading weights" bar floods plugin journals and the nightly log.
    const text = await readFile(join(repo, "bin", launcher), "utf8")
    assert.match(text, /HF_HUB_DISABLE_PROGRESS_BARS/,
      `bin/${launcher} no longer suppresses the embedder's progress bar (HF_HUB_DISABLE_PROGRESS_BARS)`)
    assert.match(text, /TRANSFORMERS_VERBOSITY/,
      `bin/${launcher} no longer silences the embedder's transformers logging`)
  })
}

test("criterion 5 (keep): splash still sets SPLASH_PORT=8001 and appends the nix default profile to PATH", async () => {
  // Regression this catches: the rewrite dropping SPLASH_PORT=8001 (splash
  // collides with oMLX on 8000) or dropping the
  // /nix/var/nix/profiles/default/bin PATH append (oMLX's minimal PATH then
  // cannot resolve profile-installed binaries).
  const text = await readFile(join(repo, "bin", "splash"), "utf8")
  assert.match(text, /SPLASH_PORT=8001\b/,
    "bin/splash no longer defaults SPLASH_PORT to 8001")
  assert.match(text, /\/nix\/var\/nix\/profiles\/default\/bin/,
    "bin/splash no longer appends the nix default profile to PATH")
})

test("criterion 5 (keep): opencoded still starts caddy alongside opencode and stops both together", async () => {
  // Regression this catches: the caddy rewrite to the profile path dropping
  // the paired lifecycle — each process must record its PID at startup and a
  // single kill must name both, or one of caddy/opencode survives as an
  // orphan holding its port.
  const text = await readFile(join(repo, "bin", "opencoded"), "utf8")
  assert.match(text, /OPENCODE_PID=\$!/,
    "bin/opencoded no longer records opencode's PID at startup")
  assert.match(text, /CADDY_PID=\$!/,
    "bin/opencoded no longer records caddy's PID at startup")
  assert.match(text, /run --config/,
    "bin/opencoded no longer starts caddy via `caddy run --config`")
  assert.match(text,
    /kill[^\n]*CADDY_PID[^\n]*OPENCODE_PID|kill[^\n]*OPENCODE_PID[^\n]*CADDY_PID/,
    "bin/opencoded no longer stops caddy and opencode with one kill")
})
