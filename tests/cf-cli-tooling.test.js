import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { access, constants, readFile, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { promisify } from "node:util"

// Contract tests for vendoring the Cloudflare `cf` CLI (npm `cf` 1.4.0) into
// this flake. Every expected value is a literal transcribed from ACCEPTANCE.md
// and the upstream npm facts, never read out of flake.nix or a config file.
// All files are read as TEXT; nothing here runs `nix build` (criterion 9 is
// verify-owned) and no test links into ~/.local/bin.
//
// Red-missing while the packaging is unimplemented: bin/cf is absent (5), and
// flake.nix has no `cf` derivation (1, 2, 3, 4). Red-behavior for the smaller
// omissions: install.sh's CMDS (6) and README's package list (7).
const repo = join(dirname(fileURLToPath(import.meta.url)), "..")
const run = promisify(execFile)

// --- Criterion 1: derivation identity and source -------------------------
const CF_PNAME = "cf"
const CF_VERSION = "1.4.0"
const CF_HASH = "sha256-p6L2TgBDV1qV2EPoQ6TQnSOiFoUt3C/1EjODcz6pDsU="
const CF_SOURCE_ROOT = "package"

// --- Criterion 8: pre-existing ground truth, verbatim --------------------
const PRESERVED = [
  ["gitnexus", "1.6.12", "sha256-iYixHnkHlisEsQp72dIR2p4BHEXkG6EuLhyhvarf0Gw=", "sha256-hDx5o0x9x3wPqSGcw+ciA6ScAjMSqonJfyNT0ZYXgng="],
  ["opencode", "2.7.0", "sha256-joNAeIIgBDBihllfFOkdKI6MzxFCJEoQX+X9xkG0g+I="],
  ["splash", "1.9.3", "sha256-1q8h7bJpKQsobCcLHl+ehmVh9JxW62X34V4+1tGxl1Y="],
]
const NOPKGS_REV = "0dd31db7e6dbf9ce05697c4545f6fe01accec994"

// The `cf = ...;` binding inside the `let` block, up to the next top-level
// binding or `in`. Catches a derivation placed in the block but not wired into
// perSystemPackages, and a `cf` defined only as a package attribute.
function cfDerivationBlock(flake) {
  const start = flake.search(/^ {8}cf = \{?/m)
  assert.notEqual(start, -1, "flake.nix defines no `cf` binding in its per-system `let` block")
  const rest = flake.slice(start)
  const end = rest.search(/\n {8}(?:in\b|[A-Za-z][A-Za-z0-9'-]* =)/)
  return end === -1 ? rest : rest.slice(0, end)
}

// A package's own derivation body, found by its `pname = "<name>";` line and
// bounded by the next top-level (8-space) binding. Tighter than a fixed slice:
// a version or hash moved outside the derivation must not pass.
function packageBlock(flake, name) {
  const at = flake.search(new RegExp(`^\\s*pname\\s*=\\s*"${name}"\\s*;`, "m"))
  assert.notEqual(at, -1, `flake.nix no longer defines a package with pname "${name}"`)
  const rest = flake.slice(at)
  const end = rest.search(/\n {8}(?:in\b|[A-Za-z][A-Za-z0-9'-]* =)/)
  return end === -1 ? rest : rest.slice(0, end)
}

// The `perSystemPackages = { ... }` literal, up to the next top-level binding
// or `in`. Bounded by bindings, not by the first `};`, because the literal's
// optionalAttrs tail contains nested closing braces.
function perSystemPackagesBlock(flake) {
  const start = flake.search(/^ {8}perSystemPackages = \{/m)
  assert.notEqual(start, -1, "flake.nix has no `perSystemPackages = { ... }` literal")
  const rest = flake.slice(start)
  const end = rest.search(/\n {8}(?:in\b|[A-Za-z][A-Za-z0-9'-]* =)/)
  return end === -1 ? rest : rest.slice(0, end)
}

// The `meta = { ... };` body of the cf derivation, bounded by the derivation's
// own closing brace rather than the first nested one.
function cfMetaBlock(block) {
  const start = block.search(/\bmeta = \{/)
  assert.ok(start !== -1, "the cf derivation declares no `meta` attribute set")
  const end = block.search(/\n {8}\};/)
  assert.ok(end !== -1, "the cf derivation's closing brace is not at the expected indentation")
  return block.slice(start, end)
}

test("criterion 1: flake.nix defines a cf derivation for npm cf 1.4.0 with the pinned tarball", async () => {
  // Falsifier: no `cf` binding, or one whose pname/version/url/hash/sourceRoot
  // differ from the npm facts (a wrong hash resolves to different bytes).
  const flake = await readFile(join(repo, "flake.nix"), "utf8")
  const block = cfDerivationBlock(flake)
  assert.match(block, new RegExp(`pname\\s*=\\s*"${CF_PNAME}"\\s*;`),
    `the cf derivation's pname is not "${CF_PNAME}"`)
  assert.match(block, new RegExp(`version\\s*=\\s*"${CF_VERSION}"\\s*;`),
    `the cf derivation's version is not "${CF_VERSION}"`)
  assert.match(block, /\bsrc\s*=\s*pkgs\.fetchurl\s*\{/,
    "the cf derivation's src is not pkgs.fetchurl")
  // Contract, not spelling: the tarball is fetched from the npm registry under
  // the `cf/-/` package path as `cf-<version>.tgz`, either written out or
  // interpolated from the derivation's own `version` binding (the same style
  // the opencode derivation uses). Still red if the host, the package path, the
  // version, or the tarball name changes.
  assert.match(block,
    /url\s*=\s*"https:\/\/registry\.npmjs\.org\/cf\/-\/cf-(?:1\.4\.0|\$\{version\})\.tgz"/,
    `the cf derivation does not fetch cf-1.4.0.tgz (or cf-\${version}.tgz) from https://registry.npmjs.org/cf/-/`)
  assert.ok(block.includes(CF_HASH), `the cf derivation does not use hash ${CF_HASH}`)
  assert.match(block, new RegExp(`sourceRoot\\s*=\\s*"${CF_SOURCE_ROOT}"\\s*;`),
    `the cf derivation does not set sourceRoot "${CF_SOURCE_ROOT}"`)
})

test("criterion 2: the cf derivation installs bin/cf under $out/libexec/cf and wraps $out/bin/cf with pkgs.nodejs_22 on PATH", async () => {
  // Falsifier: bin/cf not installed to $out/libexec/cf/, no $out/bin/cf, the
  // wrapper does not name this flake's pkgs.nodejs_22 — in which case the CLI
  // only runs against a system node — or the wrapper puts no PATH entry for
  // that same package, so npm/npx spawned by cf resolve off the caller's PATH.
  const flake = await readFile(join(repo, "flake.nix"), "utf8")
  const block = cfDerivationBlock(flake)
  assert.match(block, /\$out\/libexec\/cf\/bin\/cf/,
    "the cf derivation does not install bin/cf under $out/libexec/cf/")
  assert.match(block, /\$out\/bin\/cf/,
    "the cf derivation does not expose $out/bin/cf")
  assert.match(block, /makeWrapper\s+\$\{pkgs\.nodejs_22\}\/bin\/node|\$pkgs\.nodejs_22\/bin\/node/,
    "$out/bin/cf is not wrapped with this flake's pkgs.nodejs_22")
  assert.match(block, /--add-flags\s+"\$out\/libexec\/cf\/bin\/cf"/,
    "the $out/bin/cf wrapper does not pass $out/libexec/cf/bin/cf as its program argument")
  // Pinned node's bin directory on PATH: --prefix and --suffix both put
  // npm/npx from this flake's nodejs_22 ahead of / behind the caller's PATH.
  // Red while the wrapper passes no PATH at all, and red if the entry points
  // at another package or a bare `node`.
  assert.match(block,
    /--(?:prefix|suffix)\s+PATH\s*:\s*\$\{pkgs\.nodejs_22\}\/bin/,
    "the $out/bin/cf wrapper does not add this flake's ${pkgs.nodejs_22}/bin to PATH")
})

test("criterion 3: the cf meta sets mainProgram cf, a Cloudflare description, and cross-platform platforms", async () => {
  // Falsifier: missing mainProgram, a description that does not name
  // Cloudflare, or platforms narrowed to aarch64-darwin the way opencode and
  // splash are — cf is a Node CLI and must build on Linux too.
  const flake = await readFile(join(repo, "flake.nix"), "utf8")
  const meta = cfMetaBlock(cfDerivationBlock(flake))
  assert.match(meta, /mainProgram\s*=\s*"cf"\s*;/, "the cf meta does not set mainProgram \"cf\"")
  const description = meta.match(/description\s*=\s*"([^"]*)"\s*;/)
  assert.ok(description, "the cf meta declares no description string")
  assert.match(description[1], /Cloudflare/,
    `the cf description does not name Cloudflare: ${description[1]}`)
  assert.match(meta, /platforms\s*=\s*pkgs\.lib\.platforms\.(all|unix|linux\+darwin|unixLike)\s*;/,
    "the cf meta's platforms do not cover both macOS and Linux")
  assert.doesNotMatch(meta, /platforms\s*=\s*\[[^\]]*"aarch64-darwin"[^\]]*\]\s*;/,
    "the cf meta pins platforms to a single macOS system")
})

test("criterion 4: cf is a member of perSystemPackages so .#cf and .#everything include it", async () => {
  // Falsifier: the derivation exists but is not collected in perSystemPackages,
  // so `nix build .#cf` fails and the aggregate omits it. Asserted inside the
  // perSystemPackages literal, not anywhere in the file.
  const flake = await readFile(join(repo, "flake.nix"), "utf8")
  const block = perSystemPackagesBlock(flake)
  assert.match(block, /(?:^|[{;\s])cf\s*=\s*cf\s*;/,
    "perSystemPackages does not include `cf = cf;`")
  // Belt and braces: the aggregate's constituents are `builtins.attrValues
  // perSystemPackages`, so membership there is what makes .#everything include it.
  assert.match(flake, /constituents\s*=\s*builtins\.attrValues\s+perSystemPackages\s*;/,
    "packages.everything no longer aggregates builtins.attrValues perSystemPackages")
})

test("criterion 5: bin/cf exists, is executable, and execs the profile-installed cf", async () => {
  // Falsifier: bin/cf missing (ENOENT), not executable (mode bits), or a
  // launcher that does not resolve its own real path / execs
  // $HOME/.nix-profile/bin/cf / reads a .nix-out pointer / still invokes
  // `nix build` at runtime — the last two being the pointer layer the
  // nix-profile change deletes.
  const path = join(repo, "bin", "cf")
  await access(path, constants.X_OK)
  const info = await stat(path)
  assert.ok(info.isFile(), "bin/cf is not a regular file")
  assert.ok(info.mode & 0o111, `bin/cf is not executable (mode ${info.mode.toString(8)})`)
  const text = await readFile(path, "utf8")
  assert.match(text, /^#!\/usr\/bin\/env bash/m, "bin/cf is not a bash launcher")
  assert.match(text, /\bwhile\s+\[\s*-L\s+"\$SELF"\s*\]/,
    "bin/cf does not resolve its own real path through symlinks")
  assert.match(text, /\bREPO="\$\(cd "\$\(dirname "\$SELF"\)\/\.\." && pwd\)"/,
    'bin/cf does not set REPO to its parent directory')
  assert.match(text, /\$\{?HOME\}?\/\.nix-profile\/bin\/cf(?![\w-])/,
    'bin/cf does not exec the profile-installed binary at '
    + '$HOME/.nix-profile/bin/cf')
  assert.doesNotMatch(text, /\.nix-out/,
    'bin/cf still reads the deleted .nix-out pointer layer')
  assert.doesNotMatch(text, /nix build/,
    "bin/cf still runs nix build at runtime (launchers must exec the "
    + "profile-installed binary instead)")
  assert.match(text, /\bexec\b[^\n]*\.nix-profile\/bin\/cf[^\n]*"\$@"/,
    'bin/cf does not exec "$@" through the profile-installed binary')
})

test("criterion 6: install.sh's CMDS array includes cf", async () => {
  // Falsifier: `cf` absent from the CMDS array, so ./install.sh never links
  // bin/cf into ~/.local/bin. Asserted on the array literal only; install.sh is
  // never executed, so no link is created in the real user bin.
  const install = await readFile(join(repo, "install.sh"), "utf8")
  const match = install.match(/^CMDS=\(([^)]*)\)/m)
  assert.ok(match, "install.sh has no `CMDS=(...)` array declaration")
  const cmds = match[1].trim().split(/\s+/)
  assert.ok(cmds.includes("cf"), `install.sh's CMDS array does not include cf: ${cmds.join(" ")}`)
})

test("criterion 7: OPS.md's vendored-tooling package list names cf", async () => {
  // Falsifier: `cf` missing from the flake-package list in the "Vendored
  // tooling" section, so OPS.md understates what the flake builds. The
  // vendored-tooling docs live in OPS.md after the README split.
  const ops = await readFile(join(repo, "OPS.md"), "utf8")
  const start = ops.indexOf("## Vendored tooling")
  assert.notEqual(start, -1, 'OPS.md has no "Vendored tooling" section')
  const section = ops.slice(start, start + 2000)
  assert.match(section, /`cf`/,
    "the vendored-tooling package list does not name `cf`")
})

test("criterion 8: pre-existing packages, the nixpkgs pin, flake.lock and the default PROFILE are unchanged", async () => {
  // Falsifier: a bump or hash edit to gitnexus/opencode/splash, a moved nixpkgs
  // rev, a touched flake.lock, or a Makefile PROFILE default that is no longer
  // single-h.
  const [flake, makefile] = await Promise.all([
    readFile(join(repo, "flake.nix"), "utf8"),
    readFile(join(repo, "Makefile"), "utf8"),
  ])
  for (const [name, version, ...hashes] of PRESERVED) {
    const region = packageBlock(flake, name)
    assert.ok(region.includes(`version = "${version}";`),
      `${name} is no longer at version ${version}`)
    for (const hash of hashes) {
      assert.ok(region.includes(hash), `${name}'s pinned hash ${hash} changed`)
    }
  }
  assert.match(flake, new RegExp(`nixpkgs\\.url = "github:NixOS/nixpkgs/${NOPKGS_REV}"`),
    "the nixpkgs input no longer pins the current rev")
  const makeDefault = makefile.match(/^PROFILE\s*\??=\s*(\S+)\s*$/m)
  assert.ok(makeDefault, "Makefile has no `PROFILE ?= <name>` declaration")
  assert.equal(makeDefault[1], "single-h", "the Makefile's default PROFILE is no longer single-h")

  // flake.lock must be untouched in the working tree. `git status --porcelain`
  // reports path state, not contents, so it is mtime-independent; the
  // machine-readable --porcelain=v1 -z form makes parsing unambiguous. Untracked
  // paths are skipped: this tree already carries untracked files, so their
  // absence from the listing proves nothing and flagging them would be a false
  // positive. An edit or deletion of flake.lock does show up.
  const { stdout } = await run("git", ["status", "--porcelain=v1", "-z"], { cwd: repo })
  const entries = stdout.split("\0").filter(Boolean)
  const touched = new Set()
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    if (entry[0] === "!") {
      // A pathspec error: no paths are reported, so absence proves nothing.
      assert.fail(`git status reported an error: ${entry}`)
    }
    const status = entry.slice(0, 2)
    // A rename/copy pairs its source with a following destination field.
    if (status[0] === "R" || status[0] === "C") i += 1
    if (status === "??") continue
    touched.add(entry.slice(3))
  }
  const mustNotChange = ["flake.lock"]
  for (const path of mustNotChange) {
    assert.ok(!touched.has(path), `${path} was modified or deleted in the working tree`)
  }
})
