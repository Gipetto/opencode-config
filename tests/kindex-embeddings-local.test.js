import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"

const run = promisify(execFile)

// REPO is derived from this file's own location (the parent of `tests/`) so the
// checks keep working after the branch is merged and the scratch worktree is
// gone. A wrong derivation fails here, naming the path, not as a wall of
// ENOENTs.
const REPO = fileURLToPath(new URL("..", import.meta.url))
assert.ok(existsSync(join(REPO, "flake.nix")),
  `derived REPO ${REPO} has no flake.nix; test file is not inside <repo>/tests/`)
const FLAKE = join(REPO, "flake.nix")
const README = join(REPO, "README.md")
const INSTALL_SH = join(REPO, "install.sh")
const NIGHTLY_PLIST = join(REPO, "launchd/com.kindex.nightly.plist")
const NIGHTLY_BIN = join(REPO, "bin/kindex-nightly")
// The readonly suite never hardcodes a home path: the live config directory is
// derived from os.homedir() and is only ever touched behind the post-MERGE
// gate. Pre-merge nothing in this file reads ~/.config/kindex at all.
const HOME = homedir()
const KIN_CONFIG = join(HOME, ".config/kindex/kin.yaml")
const OPENCODE_CONFIG = join(HOME, ".config/kindex/opencode.yaml")
const DB = join(HOME, ".kindex/kindex.db")
const NIGHTLY_LOG = join(HOME, ".local/state/kindex/nightly.log")
const PATCHES = [
  join(REPO, "patches/kindex-wrapper-provider-default.patch"),
  join(REPO, "patches/kindex-extract-prompt-budget.patch"),
  join(REPO, "patches/kindex-decay-tz-normalize.patch"),
]
// Patch file names exactly as flake.nix declares them in the kindex
// derivation's patch list (criterion 12). Every patch the flake declares must
// appear here; dropping one from flake.nix must turn the check red.
const PATCH_RELS = [
  "./patches/kindex-wrapper-provider-default.patch",
  "./patches/kindex-extract-prompt-budget.patch",
  "./patches/kindex-decay-tz-normalize.patch",
]

// The phase-3 migration target values. These come from ACCEPTANCE.md and the
// kindex spec (issue #21), never from the config or README under test.
const LOCAL_PROVIDER = "local"
const LOCAL_MODEL = "Qwen/Qwen3-Embedding-0.6B"
const LOCAL_DIMENSIONS = 1024
const LOCAL_STRATEGY = "single"

const read = (path) => readFile(path, "utf8")
const TMP = process.env.TMPDIR || "/tmp"

// Minimal YAML scalar reader for the flat `embedding:` block used by both the
// configs and the README's documented block. Avoids a YAML dependency; the
// layout is one-key-per-line.
function embeddingBlock(text) {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((l) => /^embedding:\s*$/.test(l))
  if (start === -1) return null
  const block = {}
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") continue
    if (!/^\s+\S/.test(line)) break // dedent back to a top-level key
    const m = line.match(/^\s+([A-Za-z_]+):\s*(.*?)\s*$/)
    if (m) block[m[1]] = m[2]
  }
  return block
}

// Counts rows in a vec0 virtual table via its shadow rowid table, which is the
// reliable way to count vec0 contents (the virtual table itself resists a bare
// COUNT on some sqlite-vec builds). Runs on a FIXTURE db path only.
async function vectorCount(db) {
  const hasShadow = await run("sqlite3",
    ["-readonly", `file:${db}?mode=ro`,
      "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='node_vectors_rowids'"])
  if (hasShadow.stdout.trim() !== "1") return null // table absent -> no vectors
  const n = await run("sqlite3",
    ["-readonly", `file:${db}?mode=ro`, "SELECT count(*) FROM node_vectors_rowids"])
  return Number(n.stdout.trim())
}

// Resolves a built flake package output path. A failure here is a BUILD
// blocker, kept distinct from a probe failure. Returns the /nix/store path.
async function outPathFor(pkg, label) {
  let outPath
  try {
    const r = await run("nix", ["build", "--no-link", "--print-out-paths", `.#${pkg}`],
      { cwd: REPO, timeout: 900_000 })
    outPath = r.stdout.trim()
  } catch (err) {
    assert.fail(`${label}: \`nix build --no-link --print-out-paths .#${pkg}\` `
      + `failed, so the built package the checks must exercise is `
      + `unavailable: ${err.stderr || err.message}`)
  }
  assert.ok(outPath !== "" && outPath.includes("/nix/store/"),
    `${label}: \`nix build --no-link --print-out-paths .#${pkg}\` produced no `
    + `usable output path (got ${JSON.stringify(outPath)})`)
  return outPath
}

// Runs a python file against the BUILT kindex package: the package output is
// put on PYTHONPATH (kindex lives only there, not in the dev shell's propagated
// closure) inside `nix develop .#kindex` (which supplies the propagated
// libraries). The snippet is written to `pyFile`, not passed via `-c`, so the
// bash -c command line stays free of its quoting. With `bash -c script a b`,
// the script's $0 is "a" and $1 is "b" — hence the literal "sh" placeholder so
// $1 is the package output and $2 is the probe file. Returns { stdout, stderr };
// a non-zero exit THROWS naming the command and stderr (never swallowed).
async function runKindexPy(outPath, pyFile, label) {
  const argv = ["nix", "develop", ".#kindex", "--command", "bash", "-c",
    'PYTHONPATH="$1/lib/python3.13/site-packages:${PYTHONPATH:-}" exec python3 "$2"',
    "sh", outPath, pyFile]
  try {
    const r = await run(argv[0], argv.slice(1), { cwd: REPO, timeout: 900_000 })
    return { stdout: r.stdout, stderr: r.stderr }
  } catch (err) {
    throw new Error(`${label}: python probe exited non-zero: `
      + `${JSON.stringify(argv.slice(0, 6))}\nstderr: ${err.stderr || err.message}`)
  }
}

// Takes a consistent online snapshot of the live store via sqlite3's `.backup`
// dot-command, with the SOURCE connection opened read-only (`-readonly
// file:...?mode=ro`) so the copy can never write the live database.
// Never cp. Throws naming the failure on a non-zero exit.
async function backupLiveStore(copy, label) {
  await new Promise((resolve, reject) => {
    const child = execFile("sqlite3", [`file:${DB}?mode=ro`, "-readonly"],
      (err) => err ? reject(err) : resolve())
    child.stdin.on("error", reject)
    child.stdin.write(`.backup ${copy}\n`)
    child.stdin.end()
  }).catch((err) => {
    throw new Error(`${label}: failed to .backup the live store ${DB} to `
      + `${copy}: ${err.message}`)
  })
}

// Reads a single scalar from a real DB's `meta` table (kindex's generic
// key/value store, distinct from the vec0-adjacent `vec_meta`). Read-only.
// Returns null (not undefined/empty-ambiguous) when no row matches; sqlite3
// prints NULL as an empty string, so an empty result cannot be told apart
// from an empty stored value — callers assert non-null before parsing.
// `db` is an explicit path: no check here guesses the store.
async function metaValue(db, key) {
  const stmt = "SELECT value FROM meta WHERE key='" + key.replace(/'/g, "''") + "'"
  const { stdout } = await run("sqlite3", ["-readonly", `file:${db}?mode=ro`, stmt])
  const v = stdout.trim()
  return v === "" ? null : v
}

// Builds the kin-embed package and returns <out>/bin/kin-embed. Every vec0 /
// sqlite_vec / reset / fetch check goes through THIS built binary against a
// throwaway fixture — never `nix develop .#kindex`, never a live store.
async function kinEmbedBin(label) {
  const out = await outPathFor("kin-embed", label)
  const bin = join(out, "bin/kin-embed")
  assert.ok(existsSync(bin), `${label}: built kin-embed output has no bin/kin-embed at ${bin}`)
  return bin
}

// Returns the interpreter the SHIPPED kin-embed launcher actually execs, read
// out of the built output's makeWrapper `exec` line (`exec "<store>/bin/python"
// <store>/libexec/kin-embed/kin_embed.py "$@"`). The probes that must prove the
// shipped runtime works — sqlite_vec load, model load by name — run under this
// interpreter and nothing else: `nix develop .#kin-embed` is the derivation's
// DEV shell and does not carry the runtime deps (it fails sqlite_vec /
// sentence_transformers imports), so running a probe there proves nothing about
// the shipped env. Fails loudly if the exec line is absent or unparseable
// rather than silently falling back to another python.
async function kinEmbedPython(bin, label) {
  const launcher = await read(bin)
  const m = launcher.match(/^exec[ \t]+(?:"([^"]+)"|(\S+))[ \t]/m)
  assert.ok(m, `${label}: cannot parse an \`exec <interpreter> ...\` line out of `
    + `the built launcher ${bin}; refusing to guess which python the shipped `
    + `kin-embed uses (a probe run under a guessed interpreter proves nothing)`)
  const py = m[1] ?? m[2]
  assert.ok(py.includes("/nix/store/") && /(^|\/)python[^/]*$/.test(py),
    `${label}: the built launcher's exec line names ${JSON.stringify(py)}, which `
    + `is not a /nix/store python interpreter`)
  assert.ok(existsSync(py), `${label}: the interpreter the built launcher execs `
    + `(${py}) does not exist`)
  return py
}

// Runs a python file under the interpreter the built launcher execs (see
// kinEmbedPython). No dev shell, no fallback interpreter: a non-zero exit
// THROWS with stderr into the caller's assertion.
async function runKinEmbedPy(py, pyFile, label, env, timeout = 900_000) {
  const argv = [py, pyFile]
  try {
    const r = await run(argv[0], argv.slice(1), { cwd: REPO, timeout, env })
    return { stdout: r.stdout, stderr: r.stderr }
  } catch (err) {
    throw new Error(`${label}: python probe exited non-zero under the built `
      + `kin-embed interpreter ${py}\nstderr: ${err.stderr || err.message}`)
  }
}

// Runs kin-embed with an isolated environment: HOME points at `home` (so the
// tool can never read or write the real ~/.config/kindex) and HF_HOME at
// `hfHome` (so a fetch can never touch the real Hugging Face cache). SQL and
// paths go as array elements of the args (execFile), never as a third
// parameter.
async function runKinEmbed(bin, args, { home, hfHome, path, timeout = 900_000 }) {
  return run(bin, args, {
    cwd: REPO,
    timeout,
    env: { ...process.env, HOME: home, HF_HOME: hfHome, ...(path ? { PATH: path } : {}) },
  })
}

// Builds a `ps` shim in the fixture's temp dir and returns the PATH that puts it
// first. The helper's process scan runs `subprocess.run(["ps", "-axo",
// "pid=,command="])`, which resolves through PATH; this machine runs live
// `.kin-mcp-wrapped` servers for the agent session, and the helper REFUSES to
// reset while any kindex process is alive (required spec behavior, checked by
// the refusal tests). The shim prints an honest process list — real `ps` output
// with every `kin-mcp` line filtered out — so the reset success path runs
// against a scan that sees a clean machine. It is scoped to the two success-path
// invocations only: every refusal test keeps the inherited PATH and therefore
// the real scan. The shim does not touch the helper.
async function cleanPsPath(dir) {
  const shim = join(dir, "ps")
  await writeFile(shim, "#!/bin/sh\nexec /bin/ps \"$@\" | grep -v kin-mcp\n")
  await run("chmod", ["+x", shim])
  return `${dir}:${process.env.PATH}`
}

// Creates a throwaway fixture store: a real sqlite file with kindex-shaped
// source tables (nodes, edges, embedding_checkpoints), a vec0 virtual table
// plus its shadow tables, node_vector_meta, and vec_meta stamped with a
// sentinel fingerprint. sqlite_vec is loaded through the built kin-embed
// python env (a withPackages env ships no sqlite3 CLI for the extension, and
// the bare sqlite3 CLI cannot load vec0 at all). Returns { dir, db }.
async function makeFixtureStore(label, nodeRows = 3, edgeRows = 2) {
  const bin = await kinEmbedBin(label)
  const dir = await mkdtemp(join(TMP, "opencode", "kindex-reset-fixture-"))
  const py = `
import sqlite3, sqlite_vec, json
db = ${JSON.stringify(join(dir, "fixture.db"))}
c = sqlite3.connect(db)
c.enable_load_extension(True)
sqlite_vec.load(c)
c.execute("CREATE TABLE nodes (id TEXT, content TEXT, updated_at TEXT)")
c.execute("CREATE TABLE edges (from_id TEXT, to_id TEXT)")
c.execute("CREATE TABLE embedding_checkpoints (model TEXT, node_id TEXT)")
c.execute("CREATE TABLE node_vector_meta (key TEXT, value TEXT)")
c.execute("CREATE TABLE vec_meta (key TEXT, value TEXT)")
c.execute("CREATE VIRTUAL TABLE node_vectors USING vec0(embedding float[384])")
for i in range(${nodeRows}):
    c.execute("INSERT INTO nodes VALUES (?, ?, ?)", (f"n{i}", f"node {i}", "2026-01-01T00:00:00"))
for i in range(${edgeRows}):
    c.execute("INSERT INTO edges VALUES (?, ?)", (f"n{i}", "n0"))
c.execute("INSERT INTO embedding_checkpoints VALUES ('sentinel-model', 'n0')")
c.execute("INSERT INTO vec_meta VALUES ('embedding_fingerprint', ?)",
          (json.dumps({"provider": "sentinel", "model": "sentinel-model",
                       "dimensions": 384, "strategy": "single"}),))
c.execute("INSERT INTO vec_meta VALUES ('embedding_dim', '384')")
c.commit()
c.close()
print("FIXTURE_OK")
`
  const pyFile = join(dir, "make_fixture.py")
  await writeFile(pyFile, py)
  // The fixture builder runs under the interpreter the BUILT kin-embed launcher
  // execs — the shipped runtime, the lightest built env that carries sqlite_vec.
  const interp = await kinEmbedPython(bin, label)
  try {
    const r = await runKinEmbedPy(interp, pyFile, `${label} fixture builder`,
      { ...process.env, HOME: dir, HF_HOME: join(dir, "hf") })
    assert.match(r.stdout, /FIXTURE_OK/,
      `fixture builder did not report success: ${JSON.stringify(r.stdout)}`)
  } catch (err) {
    assert.fail(`${label}: failed to build the throwaway fixture store: `
      + `${err.stderr || err.message}`)
  }
  return { dir, db: join(dir, "fixture.db"), bin }
}

// Reads a table-name set from a fixture db (bare sqlite3 CLI is fine for
// sqlite_master; it is only the vec0 VIRTUAL table that needs the extension,
// and sqlite_master holds its DDL text regardless).
async function fixtureTables(db) {
  const { stdout } = await run("sqlite3",
    ["-readonly", `file:${db}?mode=ro`, "SELECT name FROM sqlite_master WHERE type='table'"])
  return new Set(stdout.trim().split("\n").map((l) => l.trim()).filter(Boolean))
}

// ---------------------------------------------------------------------------
// readonly suite — safe now. Every test here must FAIL today (phase 3 not
// implemented) and pass after. None touch the database for writing; DB reads
// are mode=ro only. The suite does not read the live ~/.config/kindex configs
// and holds no absolute /Users/shawn path (home comes from os.homedir()).
// ---------------------------------------------------------------------------

test("readonly: flake declares local embedding deps and a build-time import check", async () => {
  // Regression this catches: the flake ships sentence-transformers but without
  // pythonImportsCheck, so a broken import only surfaces at runtime when an
  // agent stalls on the first embed. Static proxy for criterion 1.
  //
  // Only sentence-transformers itself must be declared: it pulls torch,
  // transformers, huggingface-hub, numpy, scikit-learn, scipy, tqdm and
  // typing-extensions as its own dependencies and buildPythonPackage propagates
  // them, so they arrive transitively. Requiring those names literally would
  // demand a redundant hand-added dependency list.
  // Each assertion is scoped to the ONE construct it is about: the dependency
  // is spelled `sentence-transformers` (hyphen) and the import is
  // `sentence_transformers` (underscore), and neither construct may satisfy the
  // other's assertion. A shared region search is unfalsifiable — the import
  // line carries the underscore spelling, so it kept the dependency assertion
  // green after the real dependency was deleted (proven by mutation).
  const flake = await read(FLAKE)
  // kindex-pkg's own derivation body, sliced by EXPLICIT NAMED anchors, not by
  // "the next thing that looks like a binding": a generic `^\s*<name> = pkgs.`
  // end-boundary matches the kindex-pkg binding line itself (flake.nix:91),
  // which yields an empty body and makes the dependencies regex unmatchable —
  // proven by mutation (both scoped mutations failed with the extraction
  // message). Anchor lines are the derivation opening (flake.nix:91) and the
  // next sibling derivation's opening (flake.nix:131), so the region cannot
  // reach into another package's attributes.
  const lines = flake.split(/\r?\n/)
  const anchor = (needle) => lines.findIndex((l) => l.includes(needle))
  const pkgStart = anchor("kindex-pkg = pkgs.python3Packages.buildPythonApplication")
  assert.ok(pkgStart >= 0,
    "flake.nix extraction failed: no line containing "
    + "'kindex-pkg = pkgs.python3Packages.buildPythonApplication'")
  const pkgEnd = anchor("anthropic-meditate = pkgs.python3Packages.anthropic.overridePythonAttrs")
  assert.ok(pkgEnd >= 0,
    "flake.nix extraction failed: no line containing "
    + "'anthropic-meditate = pkgs.python3Packages.anthropic.overridePythonAttrs'")
  assert.ok(pkgEnd > pkgStart,
    `flake.nix extraction failed: anthropic-meditate anchor (line ${pkgEnd + 1}) `
    + `is not after the kindex-pkg anchor (line ${pkgStart + 1})`)
  const pkgBody = lines.slice(pkgStart, pkgEnd).join("\n")
  // Shapes relied on (flake.nix:103-117): kindex-pkg's dependency list is the
  // ONLY bracketed list introduced by `dependencies` in this derivation body,
  // and no `]` appears before its closing `]` — not on the
  // `dependencies = with pkgs.python3Packages; [` line, and not among the bare
  // pkg-name entries. So `dependencies ... [ ... ]` cannot swallow the separate
  // `pythonImportsCheck = [ ... ];` line further down (flake.nix:121).
  const depsList = pkgBody.match(/dependencies\s*=\s*(?:with[^[\n]*;\s*)?\[([^\]]*)\]/)
  assert.ok(depsList, "kindex-pkg has no dependencies = [ ... ] list")
  // Asserted INSIDE the dependency list ONLY: the hyphen spelling cannot be
  // satisfied by pythonImportsCheck's underscore import, and the underscore
  // spelling cannot be satisfied by the hyphen dependency entry.
  assert.match(depsList[1], /(^|\s)sentence-transformers(\s|$)/,
    "kindex-pkg's dependencies list does not contain sentence-transformers")
  assert.doesNotMatch(depsList[1], /sentence_transformers/,
    "kindex-pkg's dependencies list holds the import spelling, not a package name")
  // Separate assertion for the build-time import check: pythonImportsCheck must
  // exist on kindex-pkg and import the local-embedding library in the built
  // output (meditate is the precedent).
  const importsCheck = pkgBody.match(/pythonImportsCheck\s*=\s*\[([^\]]*)\]/)
  assert.ok(importsCheck, "kindex-pkg has no pythonImportsCheck")
  assert.match(importsCheck[1], /"sentence_transformers"/,
    "kindex-pkg's pythonImportsCheck does not import sentence_transformers")
})

test("readonly: flake exposes a kin-embed package with sentence-transformers and sqlite-vec", async () => {
  // Regression this catches (criteria 14/16/17 seam): the kin-embed helper is
  // never added to the flake, or is added without sqlite-vec (then reset
  // cannot drop the vec0 table) or without sentence-transformers (then fetch
  // cannot download). RED TODAY: flake.nix has no `kin-embed =` binding.
  const flake = await read(FLAKE)
  assert.match(flake, /^\s*kin-embed\s*=/m,
    "flake.nix declares no kin-embed package binding")
  // The kin-embed derivation body: from its binding to the next top-level
  // binding at the same indentation, so the assertions cannot be satisfied by
  // another package's attributes.
  const lines = flake.split(/\r?\n/)
  const start = lines.findIndex((l) => /^\s*kin-embed\s*=/.test(l))
  const indent = lines[start].match(/^\s*/)[0].length
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)[A-Za-z"][^=]*=/)
    if (m && m[1].length <= indent) { end = i; break }
  }
  const body = lines.slice(start, end).join("\n")
  // STATIC PROXY ONLY: the flake binds the env to a named attribute
  // (`kinEmbedPython = pkgs.python3.withPackages (...)`) that the derivation
  // then references, so the literal `withPackages` may sit just above the
  // binding line and outside this slice. The real proof is the built-output
  // leg below; this part only pins that the env the derivation references is a
  // python-with-packages env and names both modules.
  // The env is resolved BY NAME from the derivation body, not by the first
  // `withPackages` match in the file: the same flake carries other
  // python.withPackages envs (e.g. simulacrumPython) and matching the first one
  // asserts on the wrong environment entirely. Steps: find every
  // `${NAME}/bin` reference in the derivation body, require exactly one such
  // name, then locate that name's own `NAME = pkgs.python3.withPackages`
  // binding. A derivation that inlines its own python, or references two envs,
  // fails here.
  const envRefs = new Set()
  for (const m of body.matchAll(/\$\{(\w+)\}\/bin\b/g)) envRefs.add(m[1])
  // The wrapper script itself interpolates `$out/bin/...`, so a literal
  // `$out/bin` reference is expected alongside the env; anything else is a
  // second interpreter.
  for (const ref of envRefs) if (ref === "out") envRefs.delete(ref)
  assert.equal(envRefs.size, 1,
    "the kin-embed derivation does not reference exactly one `${NAME}/bin` "
    + `interpreter (found: ${JSON.stringify([...envRefs])}), so the env it `
    + "actually uses cannot be resolved by name")
  const envName = [...envRefs][0]
  const envStart = lines.findIndex((l) =>
    new RegExp(`^\\s*${envName}\\s*=\\s*pkgs\\.python3\\.withPackages\\b`).test(l))
  assert.ok(envStart >= 0,
    `the kin-embed derivation references \${${envName}}, but flake.nix has no `
    + `\`${envName} = pkgs.python3.withPackages (...)\` binding: the helper's `
    + "runtime must be a python-with-packages environment")
  // The env's module list is the bracketed list the `withPackages` lambda
  // returns — located by the construct, not by "the next `];`", so an
  // unterminated or differently-laid-out env fails loudly instead of silently
  // swallowing the following derivation's attributes. The list must close
  // before the kin-embed derivation's own binding, otherwise it is reaching
  // into another package's attributes.
  const afterEnv = lines.slice(envStart).join("\n")
  const envCall = afterEnv.match(/\bwithPackages\b[\s\S]*?\(/)
  assert.ok(envCall,
    `the ${lines[envStart].trim().split("=")[0].trim()} binding does not open a `
    + "withPackages lambda, so its module list cannot be located")
  const envList = afterEnv.match(/\bwith[^[\n]*;\s*\[([\s\S]*?)\]/)
  assert.ok(envList,
    `the ${envName} python.withPackages env has no \`with pythonPackages; [ ... ]\` `
    + "module list to read")
  const envOffset = afterEnv.indexOf(envList[0])
  const kinEmbedOffset = afterEnv.indexOf("\n" + lines[start])
  assert.ok(kinEmbedOffset === -1 || envOffset + envList[0].length <= kinEmbedOffset,
    "the python.withPackages module list does not close before the kin-embed "
    + "derivation's binding, so it cannot be read as the env's own list")
  const envText = lines[envStart] + "\n" + envCall[0] + envList[0]
  assert.match(envText, /sentence-transformers/,
    `the ${envName} env the kin-embed derivation references does not include `
    + "sentence-transformers")
  assert.match(envText, /sqlite-vec/,
    `the ${envName} env the kin-embed derivation references does not include `
    + "sqlite-vec (reset cannot load the vec0 module without it)")
  // The derivation references that named env rather than inlining its own
  // python: an inlined or separate interpreter is how a second torch enters.
  // (envName was read out of the body above, so the reference itself is proven
  // there; this pins the reference form against a bare interpreter.)
  assert.doesNotMatch(body, /pkgs\.python3(?!Packages)/,
    "the kin-embed derivation references a bare pkgs.python3 (no withPackages "
    + "env), so its runtime cannot import sentence-transformers or sqlite-vec")
  // SHARED TORCH (static leg): kindex-pkg never names torch directly — it gets
  // torch TRANSITIVELY from sentence-transformers, which is in its dependency
  // list. The env must be built from the SAME python package set those
  // dependencies come from and must not hand-add torch, so both packages
  // resolve torch from one package set and the store carries a single torch.
  // An env built from a different package set, one that hand-adds its own
  // torch, or one that drops sentence-transformers (the only torch carrier)
  // turns this red. The real proof is the realpath comparison in the dynamic
  // leg below.
  const kidxStart = lines.findIndex((l) =>
    l.includes("kindex-pkg = pkgs.python3Packages.buildPythonApplication"))
  assert.ok(kidxStart >= 0,
    "flake.nix extraction failed: no kindex-pkg buildPythonApplication line")
  const kidxDeps = lines.slice(kidxStart, start).join("\n")
    .match(/dependencies\s*=\s*(?:with[^[\n]*;\s*)?\[([^\]]*)\]/)
  assert.ok(kidxDeps, "kindex-pkg has no dependencies = [ ... ] list to check "
    + "sentence-transformers (its torch carrier) against")
  assert.match(kidxDeps[1], /(^|\s)sentence-transformers(\s|$)/,
    "kindex-pkg does not depend on sentence-transformers, so nothing in its "
    + "dependency list brings torch and the shared-torch comparison is vacuous")
  assert.match(envText, /with pythonPackages/,
    "the kin-embed python env is not built from the pythonPackages set that "
    + "kindex-pkg's dependencies come from, so it may carry its own torch")
  assert.doesNotMatch(envText, /(^|\s)torch(\s|$)/,
    "the kin-embed python env names torch explicitly: kindex already brings it, "
    + "and a hand-added entry risks a second torch in the store")
  // Exposed as a flake package: either listed literally in perSystemPackages or
  // pulled in by `inherit`, which is how meditate/signet-eval arrive.
  const psStart = lines.findIndex((l) => /^\s*perSystemPackages\s*=/.test(l))
  assert.ok(psStart >= 0, "flake.nix has no perSystemPackages binding")
  let psEnd = lines.length
  for (let i = psStart + 1; i < lines.length; i++) {
    if (/^\s*\};\s*$/.test(lines[i])) { psEnd = i; break }
  }
  const ps = lines.slice(psStart, psEnd).join("\n")
  assert.ok(/(^|[\s{])kin-embed\s*=/.test(ps) || /\binherit\b[^\n]*\bkin-embed\b/.test(ps),
    "kin-embed is not exposed in perSystemPackages, so `nix build .#kin-embed` "
    + "and the `everything` aggregate cannot see it")

  // REAL leg: the interpreter the built launcher execs — the shipped runtime,
  // not a dev shell — imports all three modules, and its torch resolves to the
  // SAME torch derivation kindex's own interpreter uses. Each python env's
  // site-packages entry is a symlink into the shared torch derivation, so the
  // raw `torch.__file__` differs per env; `os.path.realpath` is what makes the
  // comparison meaningful, and both legs must print it. A helper that pulled
  // its own torch lands on a different realpath; a dropped module or a bare
  // python fails the import.
  const bin = await kinEmbedBin("criterion kin-embed package runtime")
  const interp = await kinEmbedPython(bin, "criterion kin-embed package runtime")
  const probe = `
import sys, os, sqlite_vec, sentence_transformers, torch
print("INTERP " + sys.executable)
print("TORCH " + os.path.realpath(torch.__file__))
print("RUNTIME_OK")
`
  const probeDir = await mkdtemp(join(TMP, "opencode", "kindex-embed-env-"))
  const probeFile = join(probeDir, "probe.py")
  await writeFile(probeFile, probe)
  try {
    const r = await runKinEmbedPy(interp, probeFile, "kin-embed runtime imports", process.env)
    assert.match(r.stdout, /RUNTIME_OK/,
      `the built kin-embed interpreter did not complete the import probe: `
      + `${JSON.stringify(r.stdout)}`)
    const probeInterp = r.stdout.match(/^INTERP (\S+)/m)
    assert.ok(probeInterp && probeInterp[1] === interp,
      `the probe ran under ${probeInterp && probeInterp[1]}, not the launcher's `
      + `interpreter ${interp}`)
    const probeTorch = r.stdout.match(/^TORCH (\/nix\/store\/\S+)/m)
    assert.ok(probeTorch, "the import probe did not report a /nix/store torch path")
    // kindex's own interpreter runs the same realpath probe: its site-packages
    // torch is a symlink into the shared derivation, so only the realpath can
    // be compared against kin-embed's. `nix develop .#kindex` is the ratified
    // way to get kindex's interpreter on this machine.
    const kindexProbe = `
import os, torch
print("KTORCH " + os.path.realpath(torch.__file__))
`
    const kindexProbeFile = join(probeDir, "kindex-probe.py")
    await writeFile(kindexProbeFile, kindexProbe)
    const kr = await run("nix", ["develop", ".#kindex", "--command", "python3", kindexProbeFile],
      { cwd: REPO, timeout: 900_000 })
    const kindexEnvTorch = (kr.stdout.match(/^KTORCH (\/nix\/store\/\S+)/m) || [])[1]
    assert.ok(kindexEnvTorch,
      `kindex's interpreter did not report a realpath torch: `
      + `${JSON.stringify(kr.stdout.slice(0, 300))}`)
    assert.ok(kindexEnvTorch === probeTorch[1],
      `kin-embed's torch realpath ${probeTorch[1]} is not kindex's torch realpath `
      + `${kindexEnvTorch}: the two packages resolve to two different torches`)
  } catch (err) {
    if (err && err.code === "ERR_ASSERTION") throw err
    assert.fail(`criterion kin-embed package runtime: the built kin-embed `
      + `runtime failed the sqlite_vec/sentence_transformers/torch import or `
      + `shared-torch check: ${err.stderr || err.message}`)
  } finally {
    await rm(probeDir, { recursive: true, force: true }).catch(() => {})
  }
})

test("readonly: README documents the local embedding block (repo-owned contract)", async () => {
  // Regression this catches (criterion 3's repo half): the README block drifts
  // from the ratified target (e.g. left on the retired vendored model or the
  // wrong dimension), so the operator copies a config that cannot match the
  // stores. The readonly suite must not read the live configs, so the
  // repo-owned contract is the `embedding:` block parsed out of README.md.
  // RED TODAY: README.md has no embedding: block at all.
  const block = embeddingBlock(await read(README))
  assert.ok(block, "README.md has no `embedding:` block documenting the local config")
  assert.equal(block.provider, LOCAL_PROVIDER,
    "README embedding block: provider is not local")
  assert.equal(block.model, LOCAL_MODEL,
    `README embedding block: model is ${JSON.stringify(block.model)}, `
    + `expected ${LOCAL_MODEL}`)
  assert.equal(Number(block.dimensions), LOCAL_DIMENSIONS,
    `README embedding block: dimensions is ${block.dimensions}, `
    + `expected ${LOCAL_DIMENSIONS}`)
  assert.equal(block.strategy, LOCAL_STRATEGY,
    "README embedding block: strategy is not single")
})

test("readonly: kin-embed fetch prints the block for a config without one, without editing it", async () => {
  // Regression this catches (criterion 14, print-without-edit leg): the helper
  // silently rewrites the user's kin.yaml, or prints nothing when the file has
  // no embedding: key, so the operator never learns what to add.
  // RED TODAY: bin/kin-embed does not exist, so the built package fails.
  const bin = await kinEmbedBin("criterion 14 fetch fixture")
  const dir = await mkdtemp(join(TMP, "opencode", "kindex-fetch-print-"))
  // A fixture HOME whose kin.yaml has no `embedding:` key. The dirs are
  // created with recursive mkdir (via `mkdir -p`) — not mkdtemp, which needs a
  // unique template and cannot create a nested fixed-name path.
  const home = join(dir, "home")
  const cfgDir = join(home, ".config/kindex")
  const hfHome = join(dir, "hf")
  await run("mkdir", ["-p", cfgDir, hfHome])
  const kinYaml = join(cfgDir, "kin.yaml")
  await writeFile(kinYaml, "data_dir: ~/somewhere\n")
  const before = await readFile(kinYaml)
  let stdout
  try {
    ({ stdout } = await runKinEmbed(bin, ["fetch"], { home, hfHome }))
  } catch (err) {
    assert.fail(`criterion 14: \`kin-embed fetch\` against a fixture HOME whose `
      + `kin.yaml has no embedding: key exited non-zero: ${err.stderr || err.message}`)
  }
  // The recommended block is on stdout, key by key.
  const printed = embeddingBlock(stdout)
  assert.ok(printed, "kin-embed fetch printed no `embedding:` block for a config without one")
  assert.equal(printed.provider, LOCAL_PROVIDER, "printed block: provider is not local")
  assert.equal(printed.model, LOCAL_MODEL, "printed block: model is not Qwen/Qwen3-Embedding-0.6B")
  assert.equal(Number(printed.dimensions), LOCAL_DIMENSIONS, "printed block: dimensions is not 1024")
  assert.equal(printed.strategy, LOCAL_STRATEGY, "printed block: strategy is not single")
  // The file was NOT edited: byte-identical after the run.
  const after = await readFile(join(cfgDir, "kin.yaml"))
  assert.deepEqual(Array.from(after), Array.from(before),
    "kin-embed fetch EDITED the fixture kin.yaml; it must only print the block")
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

test("readonly: kin-embed fetch is idempotent and leaves a main ref local_files_only can resolve", async () => {
  // Regression this catches (criterion 14, idempotence + main-ref legs): fetch
  // pins a revision so no `main` ref exists (then kindex's
  // SentenceTransformer(name, local_files_only=True) fails on every run), or a
  // re-run re-downloads ~1.2 GB.
  // RED TODAY: bin/kin-embed does not exist, so the built package fails.
  const bin = await kinEmbedBin("criterion 14 idempotence")
  const dir = await mkdtemp(join(TMP, "opencode", "kindex-fetch-idem-"))
  // Fixed-name fixture HOME and HF_HOME: created with recursive mkdir, not
  // mkdtemp (which needs a unique template and cannot make a nested path).
  const home = join(dir, "home")
  const hfHome = join(dir, "hf")
  await run("mkdir", ["-p", home, hfHome])
  try {
    await runKinEmbed(bin, ["fetch"], { home, hfHome })
  } catch (err) {
    assert.fail(`criterion 14: first \`kin-embed fetch\` (default model) exited `
      + `non-zero: ${err.stderr || err.message}`)
  }
  // The cache holds the model under exactly the name the config uses.
  const modelsDir = join(hfHome, "hub", "models--" + LOCAL_MODEL.replace("/", "--"))
  assert.ok(existsSync(modelsDir),
    `fetch wrote no cache entry for ${LOCAL_MODEL} under HF_HOME=${hfHome} `
    + `(expected ${modelsDir})`)
  // A `main` ref snapshot exists: refs/main resolves to a snapshot whose
  // config.json is present, which is what local_files_only=True resolves.
  let mainRef = ""
  try {
    mainRef = (await read(join(modelsDir, "refs", "main"))).trim()
  } catch {
    assert.fail(`criterion 14: the cache for ${LOCAL_MODEL} has no refs/main — `
      + "fetch pinned a revision, so kindex's local_files_only=True load has "
      + "no `main` ref to resolve")
  }
  const snapshot = join(modelsDir, "snapshots", mainRef)
  assert.ok(existsSync(join(snapshot, "config.json")),
    `criterion 14: refs/main points at ${mainRef} but that snapshot has no `
    + "config.json — the cached model is not loadable offline")
  // Second run: exits 0 and does not re-download (no *.incomplete left, and
  // the snapshot file set is unchanged).
  const filesBefore = readdirSync(join(snapshot), { recursive: true }).map(String).sort()
  let second
  try {
    second = await runKinEmbed(bin, ["fetch"], { home, hfHome })
  } catch (err) {
    assert.fail(`criterion 14: the SECOND \`kin-embed fetch\` exited non-zero `
      + `(not safe to re-run): ${err.stderr || err.message}`)
  }
  assert.doesNotMatch(`${second.stdout}\n${second.stderr}`, /\.incomplete/,
    "the second fetch left a *.incomplete download: it re-downloaded the model")
  const filesAfter = readdirSync(join(snapshot), { recursive: true }).map(String).sort()
  assert.deepEqual(filesAfter, filesBefore,
    "the second fetch changed the snapshot's file set: it re-downloaded")
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

test("readonly: kin-embed reset refuses when another connection holds a write lock", async () => {
  // Regression this catches (criterion 15, lock leg): reset runs against a
  // store another connection holds open, drops vec_meta mid-write, and leaves
  // the live index half-dropped. The exclusive lock is the authoritative
  // guard. Fixture only — never a live store (live kin-mcp processes are
  // always up during an agent session).
  // The holder takes BEGIN IMMEDIATE (a RESERVED write lock), which still
  // permits readers, so the helper completes its validation reads and gets as
  // far as taking its own exclusive lock; that is the only scenario that
  // separates "could not take the exclusive lock" from "some earlier read
  // failed". Under BEGIN EXCLUSIVE the helper fails early in validation with
  // "is not a SQLite store" and never reaches the lock step.
  // The helper's lock wait is bounded at 10 seconds, so this test legitimately
  // takes about that long.
  // The helper's advisory live-process scan runs BEFORE the lock step, so this
  // test needs the clean-ps shim to reach the lock at all; the scan-refusal
  // test deliberately omits it because the real scan is what that test checks.
  // RED TODAY: bin/kin-embed does not exist, so the fixture build fails.
  const { dir, db, bin } = await makeFixtureStore("criterion 15 lock")
  const home = join(dir, "home")
  const hfHome = join(dir, "hf")
  // Hold BEGIN IMMEDIATE on the fixture from a separate live python process,
  // then run reset: it must refuse non-zero, not drop anything.
  const holder = `
import sqlite3, time
c = sqlite3.connect(${JSON.stringify(db)}, isolation_level=None)
c.execute("BEGIN IMMEDIATE")
print("HELD", flush=True)
time.sleep(60)
`
  const holderFile = join(dir, "holder.py")
  await writeFile(holderFile, holder)
  const child = execFile("python3", [holderFile])
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on("data", (d) => { if (String(d).includes("HELD")) resolve() })
      child.on("error", reject)
      setTimeout(() => reject(new Error("lock holder never printed HELD")), 15_000)
    })
  } catch (err) {
    child.kill()
    assert.fail(`criterion 15: could not take the fixture lock: ${err.message}`)
  }
  const shimPath = await cleanPsPath(dir)
  let refused = false
  let resetOut = ""
  try {
    const r = await runKinEmbed(bin, ["reset", db], { home, hfHome, path: shimPath, timeout: 60_000 })
    resetOut = `${r.stdout}\n${r.stderr}`
  } catch (err) {
    refused = true
    resetOut = `${err.stdout || ""}\n${err.stderr || ""}`
  } finally {
    child.kill()
  }
  assert.ok(refused,
    "criterion 15: kin-embed reset EXITED 0 while another connection held a "
    + "write lock on the fixture store — the lock is not enforced "
    + `(output: ${JSON.stringify(resetOut.trim().slice(0, 400))})`)
  // This pins the refusal to the LOCK itself: under an IMMEDIATE holder the
  // mutant that deletes `conn.execute("BEGIN EXCLUSIVE")` from
  // tools/kin-embed.py would proceed to the drops and fail with a busy error
  // instead of the lock message, turning this test red. Asserting the
  // lock-failure message is what distinguishes "refused because it could not
  // take the exclusive lock" from "refused earlier for an unrelated reason".
  assert.match(resetOut, /another connection holds/,
    "criterion 15: reset refused while the fixture was write-locked but never "
    + "reported the lock refusal (refusing: another connection holds "
    + "<path>) - the refusal may come from a later step, not the exclusive "
    + `lock (output: ${JSON.stringify(resetOut.trim().slice(0, 400))})`)
  // Refusal happened BEFORE any drop: vec_meta is still there.
  const tables = await fixtureTables(db)
  assert.ok(tables.has("vec_meta"),
    "criterion 15: the refused reset still dropped vec_meta from the locked "
    + "fixture — refusal must happen before any drop")
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

test("readonly: kin-embed reset reports the wrapped kin-mcp process as a refusal reason", async () => {
  // Regression this catches (criterion 15, process-scan leg): the scan matches
  // the literal `kin-mcp` (e.g. `pgrep -x kin-mcp`), which matches NOTHING
  // because the real process argv is `.kin-mcp-wrapped`; reset then reports a
  // clean refusal reason while live writers hold the store.
  // RED TODAY: bin/kin-embed does not exist, so the fixture build fails.
  const { dir, db, bin } = await makeFixtureStore("criterion 15 process scan")
  const home = join(dir, "home")
  const hfHome = join(dir, "hf")
  // A stand-in for the real thing: the SUBSTRING `kin-mcp` must be matched in
  // argv, exactly as `.kin-mcp-wrapped` carries it.
  const stand = join(dir, ".kin-mcp-wrapped")
  await writeFile(stand, "#!/bin/sh\nsleep 60\n")
  await run("chmod", ["+x", stand])
  const child = execFile(stand)
  child.on("error", () => {})
  await new Promise((r) => setTimeout(r, 1_500))
  let resetOut = ""
  let refused = false
  try {
    const r = await runKinEmbed(bin, ["reset", db], { home, hfHome, timeout: 60_000 })
    resetOut = `${r.stdout}\n${r.stderr}`
  } catch (err) {
    refused = true
    resetOut = `${err.stdout || ""}\n${err.stderr || ""}`
  } finally {
    child.kill()
  }
  await rm(dir, { recursive: true, force: true }).catch(() => {})
  assert.ok(refused,
    "criterion 15: reset exited 0 while a `.kin-mcp-wrapped` process was "
    + `alive (output: ${JSON.stringify(resetOut.trim().slice(0, 400))})`)
  assert.match(resetOut, /kin-mcp/,
    "criterion 15: reset refused but never REPORTED the live kindex process "
    + "as a refusal reason")
  assert.doesNotMatch(resetOut, /kin-mcp not running|no kin-mcp/i,
    "criterion 15: reset's process scan reported no live kin-mcp although a "
    + "`.kin-mcp-wrapped` process was alive — the scan matches the literal "
    + "name instead of the argv substring")
})

test("readonly: kin-embed reset backs up before dropping and prints the fingerprint and backup path", async () => {
  // Regression this catches (criterion 15, backup leg): reset drops the vector
  // tables with no restorable snapshot (or a plain file copy that misses the
  // WAL), and the operator has no undo. Fixture store carries a sentinel
  // vec_meta fingerprint.
  // RED TODAY: bin/kin-embed does not exist, so the fixture build fails.
  const { dir, db, bin } = await makeFixtureStore("criterion 15 backup")
  const home = join(dir, "home")
  const hfHome = join(dir, "hf")
  // This machine runs live `.kin-mcp-wrapped` servers, so the real scan would
  // (correctly) refuse; the shim PATH isolates only this success-path run.
  const shimPath = await cleanPsPath(dir)
  let stdout
  try {
    ({ stdout } = await runKinEmbed(bin, ["reset", db],
      { home, hfHome, path: shimPath, timeout: 60_000 }))
  } catch (err) {
    assert.fail(`criterion 15: \`kin-embed reset\` on the unlocked fixture store `
      + `exited non-zero: ${err.stderr || err.message}`)
  }
  // The stored fingerprint is printed BEFORE the drop (the sentinel proves the
  // value printed came from the store, not from a constant).
  assert.match(stdout, /sentinel-model/,
    "criterion 15: reset never printed the stored vec_meta fingerprint "
    + "(the fixture's fingerprint model is sentinel-model)")
  // A backup path is printed and the file exists and is integrity-clean.
  const pathMatch = stdout.match(/(\S*fixture\.db\.pre-local-embed\S*)/)
  assert.ok(pathMatch,
    `criterion 15: reset printed no backup path matching `
    + `DB.pre-local-embed<timestamp> (stdout: ${JSON.stringify(stdout.slice(0, 600))})`)
  const backup = pathMatch[1]
  assert.ok(existsSync(backup), `criterion 15: printed backup path ${backup} does not exist`)
  const { stdout: check } = await run("sqlite3", [`file:${backup}?mode=ro`, "PRAGMA integrity_check"])
  assert.equal(check.trim(), "ok",
    "criterion 15: the backup reset printed is not an integrity-clean sqlite database")
  // The backup is RESTORABLE: it still holds the pre-drop vec_meta row.
  const { stdout: fp } = await run("sqlite3",
    ["-readonly", `file:${backup}?mode=ro`, "SELECT value FROM vec_meta WHERE key='embedding_fingerprint'"])
  assert.match(fp, /sentinel-model/,
    "criterion 15: the backup does not contain the pre-drop vec_meta — it was "
    + "taken after the drop or is not restorable")
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

test("readonly: kin-embed reset drops the vector tables, keeps checkpoints, leaves nodes and edges", async () => {
  // Regression this catches (criterion 16): reset deletes rows instead of
  // dropping the vec0 virtual table (a bare sqlite3 cannot even load vec0),
  // or it drops embedding_checkpoints / touches nodes or edges.
  // RED TODAY: bin/kin-embed does not exist, so the fixture build fails.
  const { dir, db, bin } = await makeFixtureStore("criterion 16 drop")
  const home = join(dir, "home")
  const hfHome = join(dir, "hf")
  // Same scoping as the backup check: shim PATH for the success path only.
  const shimPath = await cleanPsPath(dir)
  try {
    await runKinEmbed(bin, ["reset", db],
      { home, hfHome, path: shimPath, timeout: 60_000 })
  } catch (err) {
    assert.fail(`criterion 16: \`kin-embed reset\` on the fixture store exited `
      + `non-zero: ${err.stderr || err.message}`)
  }
  const tables = await fixtureTables(db)
  for (const gone of ["node_vectors", "node_vector_meta", "vec_meta",
    "node_vectors_chunks", "node_vectors_info", "node_vectors_rowids",
    "node_vectors_vector_chunks00"]) {
    assert.ok(!tables.has(gone),
      `criterion 16: ${gone} survived reset — the drop must go through a `
      + "sqlite-vec-loaded connection and remove the vec0 table and every shadow table")
  }
  assert.ok(tables.has("embedding_checkpoints"),
    "criterion 16: reset dropped embedding_checkpoints; the model-tagged cache must survive")
  const { stdout: counts } = await run("sqlite3", ["-readonly", `file:${db}?mode=ro`,
    "SELECT (SELECT count(*) FROM nodes), (SELECT count(*) FROM edges)"])
  assert.equal(counts.trim(), "3|2",
    "criterion 16: reset changed the nodes/edges counts on the fixture store "
    + `(expected 3|2, got ${counts.trim()})`)
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

test("readonly: no tracked file names an absolute path as the embedding model value", async () => {
  // Regression this catches (criterion 17, static leg a): a config or doc
  // hardcodes a machine-specific model PATH (the retired vendored route), so a
  // bare machine resolves nothing. GREEN NOW: no tracked file matches, and the
  // check stays green while none does (this check overlaps criterion 19's
  // territory for model values).
  // git grep exits 1 with no matches; treat that as an empty result rather
  // than a crash (same pattern as criterion 19's check below).
  const r = await run("git", ["grep", "-n", "-I",
    "-E", "(model|MODEL)[\"' ]*[:=][\"' ]*/", "--", "*"],
    { cwd: REPO }).catch((err) => ({ stdout: err.stdout || "" }))
  const hits = (r.stdout || "").trim().split("\n").filter(Boolean)
    // The test file itself demonstrates the negative pattern in a message; it
    // is not a config value. Nothing else may match.
    .filter((l) => !l.startsWith("tests/kindex-embeddings-local.test.js:"))
  assert.deepEqual(hits, [],
    "tracked files name an absolute path as an embedding model value "
    + "(a machine-specific path a bare machine cannot resolve):\n" + hits.join("\n"))
})

test("readonly: every command the README orders exists as a launcher or flake output", async () => {
  // Regression this catches (criterion 17, static leg b): the README's Local
  // embeddings steps order a command (`kin-embed`) that has no bin/ launcher
  // or flake package, so the bare-machine run stops at step 2 with
  // command-not-found. RED TODAY: README has no Local embeddings section.
  const readme = await read(README)
  const sec = readme.split(/^## /m).find((s) => /^Local embeddings\b/.test(s))
  assert.ok(sec,
    "README.md has no `## Local embeddings` section; the ordered steps the "
    + "bare-machine criterion is written against do not exist")
  // Commands the section orders: every backticked first token that looks like
  // one of our launchers (kin, kin-embed, kin-mcp, ...), not prose.
  const cmds = new Set()
  for (const m of sec.matchAll(/`([a-z][a-z0-9-]+)(?:\s[^`]*)?`/g)) {
    if (/^(kin|kin-embed|kin-mcp|gitnexus|sim|advocate|meditate|pact|signet-eval|opencoded|oc)$/.test(m[1])) {
      cmds.add(m[1])
    }
  }
  assert.ok(cmds.size >= 2,
    "the Local embeddings section names no launcher commands in backticks — "
    + "the extraction found nothing to check, which makes this assertion vacuous")
  const flake = await read(FLAKE)
  const missing = []
  for (const cmd of cmds) {
    const launcher = existsSync(join(REPO, "bin", cmd))
    // A command is satisfied by EITHER a flake package binding (`cmd =`) or an
    // `inherit` line that carries it. The disjunction must be parenthesised:
    // `&&` binds tighter than `||`, so an unparenthesised `A || B && cmd === X`
    // silently ignores A for every command but X.
    const inherited = new RegExp(`\\binherit\\b[^\\n]*\\b${cmd.replace(/-/g, "\\-")}\\b`).test(flake)
    const flakeOut = new RegExp(`(^|[{,;\\s])${cmd.replace(/-/g, "\\-")}\\s*=`).test(flake)
      || inherited
    // A command is satisfied by EITHER leg, matching the comment above and the
    // assertion message. `kin` and `kin-mcp` are bin/ launchers over the
    // `kindex`/`kindex-mcp` flake packages, so they never carry a same-named
    // flake binding; requiring both legs reported them missing. A command with
    // NEITHER leg still lands in `missing`.
    if (!launcher && !flakeOut) missing.push(`${cmd} (launcher=${launcher} flake=${flakeOut})`)
  }
  assert.deepEqual(missing, [],
    "README-ordered commands missing a bin/ launcher or flake output: " + missing.join(", "))
})

test("readonly: cold HF_HOME fetch downloads the model and it loads by name offline", async () => {
  // Regression this catches (criterion 17, cold-cache leg): fetch writes a
  // cache layout that SentenceTransformer(name, local_files_only=True) cannot
  // resolve offline, so the first post-merge run needs network anyway.
  // RED TODAY: bin/kin-embed does not exist, so the built package fails.
  const bin = await kinEmbedBin("criterion 17 cold fetch")
  const dir = await mkdtemp(join(TMP, "opencode", "kindex-cold-hf-"))
  const home = join(dir, "home")
  const hfHome = join(dir, "hf")
  try {
    await runKinEmbed(bin, ["fetch"], { home, hfHome })
  } catch (err) {
    assert.fail(`criterion 17: \`kin-embed fetch\` with HF_HOME pointed at the `
      + `empty temp dir ${hfHome} exited non-zero: ${err.stderr || err.message}`)
  }
  // Load by name with local_files_only=True under that SAME HF_HOME, through
  // the interpreter the BUILT launcher execs (the shipped runtime; the
  // `.#kin-embed` dev shell does not carry sentence-transformers). No
  // try/except in the probe: any load failure exits non-zero into the
  // assertion below.
  const py = `
from sentence_transformers import SentenceTransformer
m = SentenceTransformer(${JSON.stringify(LOCAL_MODEL)}, local_files_only=True)
v = m.encode("kindex local embedding probe", normalize_embeddings=True)
print(len(v))
`
  const pyFile = join(dir, "cold_load.py")
  await writeFile(pyFile, py)
  let out
  try {
    const interp = await kinEmbedPython(bin, "criterion 17 cold fetch")
    const r = await runKinEmbedPy(interp, pyFile, "criterion 17 cold load",
      { ...process.env, HOME: home, HF_HOME: hfHome })
    out = r.stdout.trim()
  } catch (err) {
    assert.fail(`criterion 17: the model failed to load BY NAME with `
      + `local_files_only=True under the same HF_HOME the fetch wrote to: `
      + `${err.stderr || err.message}`)
  }
  assert.equal(out, String(LOCAL_DIMENSIONS),
    `model encoded ${out} dims, expected ${LOCAL_DIMENSIONS}`)
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

test("readonly: install.sh CMDS, the README launcher count, and the uninstall rm list agree", async () => {
  // Regression this catches (criterion 18): kin-embed is added to install.sh
  // but the README count / uninstall rm line is left behind (or the reverse),
  // so an uninstall silently leaves a stale launcher on PATH.
  // RED TODAY: install.sh CMDS has no kin-embed and the README still says
  // "eight" with an eight-name rm list.
  const install = await read(INSTALL_SH)
  const cmdsLine = install.match(/^CMDS=\(([^)]*)\)/m)
  assert.ok(cmdsLine, "install.sh has no `CMDS=(...)` line to parse")
  const cmds = new Set(cmdsLine[1].trim().split(/\s+/).filter(Boolean))
  const readme = await read(README)
  // The README launcher count: the sentence that counts the launchers
  // install.sh symlinks ("symlinks the <N> launchers").
  const countMatch = readme.match(/symlinks the (\w+) launchers/)
  assert.ok(countMatch,
    "README has no `symlinks the <N> launchers` sentence to parse the count from")
  const WORDS = { eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13 }
  const word = countMatch[1].toLowerCase()
  assert.ok(word in WORDS, `README launcher count is the unparseable word ${JSON.stringify(word)}`)
  const count = WORDS[word]
  // The uninstall rm line: `rm ~/.local/bin/{a,b,c}`.
  const rmMatch = readme.match(/rm ~\/\.local\/bin\/\{([^}]*)\}/)
  assert.ok(rmMatch, "README has no `rm ~/.local/bin/{...}` uninstall line to parse")
  const rmList = new Set(rmMatch[1].split(",").map((s) => s.trim()).filter(Boolean))
  assert.ok(cmds.has("kin-embed"),
    "install.sh CMDS does not include kin-embed (install.sh:18)")
  assert.ok(rmList.has("kin-embed"),
    "the README uninstall rm list does not include kin-embed")
  assert.equal(count, cmds.size,
    `README says ${count} launchers but install.sh CMDS lists ${cmds.size} `
    + `(${[...cmds].join(", ")})`)
  assert.deepEqual([...rmList].sort(), [...cmds].sort(),
    "the README uninstall rm list and install.sh CMDS are not the same set: "
    + `rm-only=${[...rmList].filter((x) => !cmds.has(x))}, `
    + `cmds-only=${[...cmds].filter((x) => !rmList.has(x))}`)
})

test("readonly: no tracked file still names the retired vendored model or 384", async () => {
  // Regression this catches (criterion 19): a repo file still points at the
  // retired target (vendor/all-MiniLM-L6-v2 or the 384-dim fingerprint), so a
  // post-merge operator copies a retired config. `git grep` on TRACKED files
  // only: a naive recursive grep hits opencode.json's `16384` and the
  // untracked ACCEPTANCE.md.
  // This test file is excluded by pathspec: it is where the forbidden strings
  // must be written down in order to search for them, and its reset fixture
  // deliberately builds a mismatched-vector store (a float[384] vec0 table
  // with a 384-dim vec_meta) to prove `kin-embed reset` drops it. Every other
  // tracked file must stay clean.
  const checks = [
    ["vendor/all-MiniLM-L6-v2", ["-F", "vendor/all-MiniLM-L6-v2"]],
    ["all-MiniLM-L6-v2", ["-F", "all-MiniLM-L6-v2"]],
    ["bare 384", ["-n", "\\b384\\b"]],
  ]
  const hits = []
  for (const [label, args] of checks) {
    const r = await run("git", ["grep", "-n", ...args, "--", "*",
      ":(exclude)tests/kindex-embeddings-local.test.js"],
      { cwd: REPO }).catch((err) => ({ stdout: err.stdout || "" }))
    for (const line of (r.stdout || "").trim().split("\n").filter(Boolean)) hits.push(`${label}: ${line}`)
  }
  assert.deepEqual(hits, [],
    "tracked files still reference the retired vendored target:\n" + hits.join("\n"))
})

test("readonly: the nightly launchd plist declares no HF_HOME key", async () => {
  // Regression this catches: someone adds an HF_HOME entry to the nightly
  // plist, so the nightly resolves a DIFFERENT Hugging Face cache than
  // `kin-embed fetch` writes and the first post-merge nightly needs network.
  // The property being protected is "the nightly resolves the same HF cache as
  // kin-embed fetch", NOT "the plist has no environment": an unrelated PATH or
  // HOME entry must stay green. The single assertion below is criterion 11's
  // assigned falsifier; it matches the whole plist, so no scoped inner check is
  // needed.
  const plist = await read(NIGHTLY_PLIST)
  assert.doesNotMatch(plist, /<key>HF_HOME<\/key>/,
    "launchd/com.kindex.nightly.plist declares an HF_HOME key: the nightly "
    + "would resolve a different model cache than kin-embed fetch writes")
})

test("readonly: pre-flight confirms the intended database and a verified backup", async () => {
  // Regression this catches: the migration pointed at the wrong DB (e.g. the
  // quizstreak profile store) or took a backup that is not integrity-clean.
  // Criterion 4 (pre-flight read + verified-backup half).
  //
  // The zero-vectors-before-backfill claim is a PRE-migration precondition the
  // orchestrator verified, not a post-state criterion; after a successful
  // backfill the store legitimately holds vectors, so asserting zero here would
  // assert the wrong state. See ACCEPTANCE.md criterion 4.
  assert.ok(existsSync(DB), `expected database not found at ${DB}`)
  const journal = await run("sqlite3", ["-readonly", `file:${DB}?mode=ro`, "PRAGMA journal_mode"])
  assert.match(journal.stdout, /wal|delete|memory/i, "database is not a readable sqlite file")
  // The resolved DB must be the intended main graph, NOT the quizstreak profile
  // store. A path comparison proves nothing (two literals that cannot collide),
  // so discriminate on store CONTENT: the main graph carries roughly 7,500
  // vector rows in node_vectors_rowids, the quizstreak profile store roughly
  // 970. A resolved store in the profile-store range is the wrong database.
  const mainTables = await run("sqlite3", ["-readonly", `file:${DB}?mode=ro`,
    "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='nodes'"])
  assert.equal(mainTables.stdout.trim(), "1",
    `resolved database ${DB} has no 'nodes' table; not the intended main kindex graph`)
  const shadow = await run("sqlite3", ["-readonly", `file:${DB}?mode=ro`,
    "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='node_vectors_rowids'"])
  assert.equal(shadow.stdout.trim(), "1",
    `resolved database ${DB} has no 'node_vectors_rowids' shadow table; `
    + "cannot confirm it is the main graph rather than a profile store")
  const vectorRows = Number((await run("sqlite3",
    ["-readonly", `file:${DB}?mode=ro`, "SELECT count(*) FROM node_vectors_rowids"])).stdout.trim())
  assert.ok(vectorRows > 5000,
    `resolved database ${DB} holds only ${vectorRows} vector rows: it looks like `
    + "the quizstreak profile store (~970 rows), not the main kindex graph (~7,500)")
  // A verified backup must exist and pass PRAGMA integrity_check. The
  // orchestrator's backups are DIRECTORIES named kindex-db-backup-*/ each
  // holding kindex.db (the migration snapshot), not flat files; the post
  // suite's .backup re-derives a fresh consistent copy of the live DB.
  const backupDir = join(TMP, "opencode")
  const { stdout: listing } = await run("find", [backupDir, "-maxdepth", 2,
    "-path", "*/kindex-db-backup-*/kindex.db", "-type", "f"])
  const backups = listing.trim().split("\n").filter(Boolean)
  let verified = null
  for (const b of backups) {
    const check = await run("sqlite3", [`file:${b}?mode=ro`, "PRAGMA integrity_check"])
    if (check.stdout.trim() === "ok") { verified = b; break }
  }
  assert.ok(verified,
    `no integrity-clean kindex backup found under ${backupDir} `
    + `(checked ${backups.length} kindex-db-backup-*/kindex.db)`)
})

test("readonly: nightly log has no failure storm and throttle is normal", async () => {
  // Regression this catches: the local provider fails every embed, so the
  // nightly log fills with per-node errors, or a debug throttle was left on.
  // Criterion 10.
  assert.ok(existsSync(NIGHTLY_LOG),
    `nightly log not found at ${NIGHTLY_LOG}; cannot confirm no failure storm`)
  const log = await read(NIGHTLY_LOG)
  const failures = (log.match(/error|fail|exception|traceback|unavailable/gi) || []).length
  // A failure storm is dozens+ of embedding errors in one run.
  assert.ok(failures < 25, `nightly log has ${failures} failure lines (failure storm?)`)
  // Throttle restored to normal: the nightly script must not carry a debug
  // sleep/throttle knob left behind from the migration.
  const nightly = await read(NIGHTLY_BIN)
  assert.doesNotMatch(nightly, /KINDEX_[A-Z_]*(THROTTLE|SLEEP|RATE_LIMIT)/,
    "nightly script still carries a migration throttle knob")
})

test("readonly: keep-list verbs are declared and every declared patch is still declared", async () => {
  // Regression this catches: the embedding migration breaks keyword search /
  // capture / accept / dedup / prune, or one of the kindex patches is dropped
  // from the derivation. Criterion 12.
  //
  // STATIC PROXY: the patches apply to the PINNED KINDEX SOURCE TARBALL
  // (flake.nix:99, source from the non-flake input at flake.nix:8-9), which is
  // not present in the repo, so `git apply --check` cannot target it. The true
  // falsifier is `nix build` (the kindex 0.54.2 built from this flake carries
  // all three patches); this check asserts what is observable: EVERY patch file
  // exists and flake.nix still declares EVERY one of them in the kindex
  // derivation's patch list. Removing any one of the three from flake.nix, or
  // deleting any one patch file, turns this red. See ACCEPTANCE.md criterion 12
  // gap.
  for (const patch of PATCHES) {
    assert.ok(existsSync(patch), `patch missing: ${patch}`)
  }
  const flake = await read(FLAKE)
  const patchList = flake.match(/patches\s*=\s*\[([^\]]*)\]/)
  assert.ok(patchList, "flake.nix has no patches = [ ... ] list")
  for (const rel of PATCH_RELS) {
    assert.ok(patchList[1].includes(rel),
      `flake.nix kindex patch list no longer declares ${rel}`)
  }
  // Keep-list CLI verbs must still be DECLARED in the installed kin's help
  // output. This confirms declaration only; it does not execute the verbs, and
  // dedup is unverifiable here (ACCEPTANCE.md criterion 12).
  const { stdout } = await run("kin", ["--help"])
  for (const verb of ["search", "add", "candidate", "cron"]) {
    assert.match(stdout, new RegExp(`\\b${verb}\\b`),
      `kin no longer exposes keep-list verb: ${verb}`)
  }
})

test("readonly: advisory lock expiry tolerates a UTC ('Z') expires_at", async () => {
  // Regression this catches (criterion 13, lock site): active_lock compares a
  // naive-local clock (`datetime.now()`) against `expires_at`, which some
  // writers store as UTC with a "Z" suffix. `datetime.fromisoformat` parses
  // that as offset-aware and the comparison at store.py:299 raises TypeError,
  // which the surrounding `except (ValueError, TypeError): pass` SWALLOWS, so a
  // long-expired lock is reported as still active forever. The repo patch
  // (patches/kindex-decay-tz-normalize.patch) folds the parsed value to naive
  // local, so an expired UTC lock reads as absent.
  //
  // Falsifier: run the same call against an UNPATCHED build and active_lock
  // returns the lock dict (the swallowed TypeError keeps a six-year-old lock
  // alive); the PATCHED build returns None. Pure function, no database, so it
  // is safe to run now (readonly). The snippet must NOT swallow exceptions: no
  // try/except, so any error exits non-zero rather than faking a pass.
  const dir = await mkdtemp(join(TMP, "opencode", "kindex-lock-tz-"))
  const py = `
from kindex.store import active_lock
past = "2020-01-01T00:00:00.000000Z"
node = {"extra": {"lock": {"agent": "a", "acquired_at": past, "expires_at": past}}}
result = active_lock(node)
print("NONE" if result is None else "LOCK")
`
  const pyFile = join(dir, "lock_probe.py")
  await writeFile(pyFile, py)
  const outPath = await outPathFor("kindex", "criterion 13 lock fixture")
  let stdout, stderr
  try {
    ({ stdout, stderr } = await runKindexPy(outPath, pyFile, "criterion 13 lock"))
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    assert.fail(`criterion 13: active_lock probe on the mixed naive/UTC lock `
      + `fixture failed: ${err.message}`)
  }
  await rm(dir, { recursive: true, force: true }).catch(() => {})
  const out = String(stdout).trim()
  assert.ok(out === "NONE" || out === "LOCK",
    "criterion 13: could not parse the active_lock result from the probe's "
    + `stdout (expected NONE or LOCK)\nstderr: ${stderr}\nstdout: ${JSON.stringify(out)}`)
  assert.equal(out, "NONE",
    "criterion 13: an advisory lock whose expires_at is UTC '2020-01-01...Z' "
    + "(long expired) is being reported as ACTIVE: active_lock returned the "
    + "lock dict instead of None, because store.py:299 swallows the naive/UTC "
    + "TypeError and keeps the stale lock alive forever")
})

// ---------------------------------------------------------------------------
// post suite — touches the DB or runs a drain. Gated behind
// KINDEX_MIGRATION_POST=1. Without it, every test FAILS EXPLICITLY as
// "NOT RUN" so a gated check is never mistaken for a pass.
//
// A SECOND gate, KINDEX_MERGE_POST=1, additionally guards every check that
// needs a WORKING LOCAL EMBEDDING PROVIDER or reads a LIVE store at its
// post-migration 1024d identity: pre-merge the live stores are still the
// vendored 384d remote-provider era and `kin` cannot embed at all (bin/kin
// builds against the main checkout, which lacks sentence-transformers until
// this branch merges). Those checks must report NOT RUN until the operator
// runs the live migration after the merge, never pass, never a false red.
// ---------------------------------------------------------------------------

const POST = process.env.KINDEX_MIGRATION_POST === "1"
function postGate() {
  if (!POST) {
    assert.fail("NOT RUN: post-migration check requires KINDEX_MIGRATION_POST=1 "
      + "(touches the database or runs a drain). This is not a pass.")
  }
}

const MERGE = process.env.KINDEX_MERGE_POST === "1"
function mergeGate() {
  postGate()
  if (!MERGE) {
    assert.fail("NOT RUN: post-MERGE check requires KINDEX_MERGE_POST=1 in "
      + "addition to KINDEX_MIGRATION_POST=1 (it needs a working local "
      + "embedding provider or reads the live store at its post-migration "
      + "1024d identity; pre-merge the stores are still 384d and kin cannot "
      + "embed). This is not a pass.")
  }
}

// Reads a single scalar from the LIVE store read-only via the sqlite3 CLI.
// SQL is the THIRD ELEMENT of the args array (run is promisify(execFile)),
// never a third parameter. Post-suite only.
async function sqliteRo(stmt) {
  const { stdout } = await run("sqlite3", ["-readonly", `file:${DB}?mode=ro`, stmt])
  return stdout.trim()
}

// Reads the node_vectors vec0 table's declared DDL and the vec_meta rows
// through ONE python connection with sqlite-vec loaded the same way
// production loads it (sqlite_vec.load), inside `nix develop .#kindex`. There
// is no plain-sqlite3 fallback: a bare sqlite3 cannot load the vec0 module, so
// a failure here means the real environment lacks the extension. Post-suite
// only.
async function sqliteRoVec(py) {
  const dir = await mkdtemp(join(TMP, "opencode", "kindex-vec-ro-"))
  const pyFile = join(dir, "vec_ro.py")
  await writeFile(pyFile, py)
  try {
    const r = await run("nix", ["develop", ".#kindex", "--command", "python3", pyFile],
      { cwd: REPO, timeout: 900_000 })
    return JSON.parse(r.stdout.trim())
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

// Resolves the BUILT kindex package output path (kindex lives only at
// <out>/lib/python3.13/site-packages, not in the dev shell's propagated
// closure). A build failure is a blocker, kept distinct from a probe failure.
async function kindexOutPath(label) {
  return outPathFor("kindex", label)
}

// Counts vec0 rows in the LIVE store via its shadow rowid table (the virtual
// table itself resists a bare COUNT on some sqlite-vec builds). Read-only.
async function liveVectorCount() {
  const hasShadow = await sqliteRo(
    "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='node_vectors_rowids'")
  if (hasShadow !== "1") return null // table absent -> no vectors
  return Number(await sqliteRo("SELECT count(*) FROM node_vectors_rowids"))
}

test("post: pre-flight takes a verified consistent backup via .backup", async () => {
  // Regression this catches: a plain `cp` of a live WAL database, which yields
  // a torn/inconsistent snapshot. Only .backup is allowed. Criterion 4 (backup).
  // POST only: sqlite3's .backup of a read-only-opened source needs no
  // embedding provider and no post-migration identity.
  postGate()
  const tmp = join(TMP, "opencode", `kindex-backup-${Date.now()}.db`)
  // Consistent online snapshot via sqlite3's .backup dot-command, never cp.
  // The SOURCE opens read-only ("file:DB?mode=ro" + "-readonly"): a
  // read-write sqlite3 open can checkpoint the WAL and take locks against live
  // writers, and this suite's rule is that the live store is only ever opened
  // read-only. backupLiveStore is the same read-only .backup invocation.
  await backupLiveStore(tmp, "pre-flight backup")
  const { stdout } = await run("sqlite3", [tmp, "PRAGMA integrity_check"], { })
  assert.equal(stdout.trim(), "ok", "backup is not an integrity-clean sqlite database")
  await run("rm", ["-f", tmp]).catch(() => {})
})

test("post: node_vectors is a vec0 table at float[1024] with a local vec_meta stamp", async () => {
  // Regression this catches: the table was rebuilt at the wrong dimension
  // (float[384] left over from the vendored model) or vec_meta was never
  // re-stamped for the local model, so the store's identity is inconsistent.
  // Criterion 5's post-state.
  //
  // Post-migration the tables are NOT empty: kindex legitimately RECREATES
  // node_vectors at float[1024] and RE-STAMPS vec_meta with the new
  // fingerprint. That re-stamp is the success signal, not a failure. The
  // criterion's point — reaching the vec0 virtual table through a connection
  // with sqlite-vec loaded — is demonstrated by reading the table's declared
  // dimension through such a connection (sqliteRoVec), which fails without the
  // extension.
  //
  // MERGE-gated: pre-merge the live store is still the vendored float[384]
  // era, so this check cannot pass (and must not falsely fail) until the
  // operator runs the live 1024d migration after the merge.
  mergeGate()
  // node_vectors exists and declares float[1024], not float[384], and vec_meta
  // is readable — all through ONE python connection with sqlite-vec loaded the
  // same way production loads it (sqlite_vec.load), inside
  // `nix develop .#kindex`. Reading the vec0 DDL through such a connection IS
  // the criterion's point: without the loaded extension the query fails. There
  // is no plain-sqlite3 fallback anywhere in this path (sqliteRoVec throws),
  // so a "module missing" result can only mean the real environment lacks it.
  const py = `
import json, sqlite3, sqlite_vec
c = sqlite3.connect(${JSON.stringify(`file:${DB}?mode=ro`)}, uri=True)
c.enable_load_extension(True)
sqlite_vec.load(c)
row = c.execute(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='node_vectors'"
).fetchone()
meta = dict(c.execute("SELECT key, value FROM vec_meta "
                      "WHERE key IN ('embedding_dim', 'embedding_fingerprint')"))
print(json.dumps({"sql": row[0] if row else None, "meta": meta}))
`
  let vec
  try {
    vec = await sqliteRoVec(py)
  } catch (err) {
    assert.fail(`could not read the vec store through a vec-loaded connection: ${err.message}`)
  }
  const decl = vec.sql
  assert.ok(decl, "node_vectors table does not exist")
  assert.match(decl, /float\[1024\]/,
    `node_vectors is not declared float[1024]: ${decl}`)
  assert.doesNotMatch(decl, /float\[384\]/,
    "node_vectors still declares float[384] (vendored-model leftover)")
  // vec_meta is re-stamped with the local fingerprint.
  const metaDim = vec.meta.embedding_dim
  assert.ok(metaDim !== undefined && metaDim !== null,
    "vec_meta has no embedding_dim row")
  assert.equal(String(metaDim), String(LOCAL_DIMENSIONS),
    `vec_meta embedding_dim is ${metaDim}, expected ${LOCAL_DIMENSIONS}`)
  const fp = vec.meta.embedding_fingerprint
  assert.ok(fp, "vec_meta has no embedding_fingerprint")
  const fpObj = JSON.parse(fp)
  assert.equal(fpObj.provider, LOCAL_PROVIDER, "fingerprint provider is not local")
  assert.equal(fpObj.dimensions, LOCAL_DIMENSIONS,
    `fingerprint dimensions is not ${LOCAL_DIMENSIONS}`)
  assert.equal(fpObj.strategy, LOCAL_STRATEGY, "fingerprint strategy is not single")
  assert.ok(typeof fpObj.model === "string" && fpObj.model.includes(LOCAL_MODEL),
    `fingerprint model does not name the by-name model ${LOCAL_MODEL}: ${fpObj.model}`)
})

test("post: a small bounded drain writes real vectors", async () => {
  // Regression this catches: the drain runs but writes nothing (provider
  // returns None), so the queue never empties and search stays vectorless.
  // Criterion 6.
  //
  // A bare count > 0 is insufficient: measured 2026-12-09, the live store
  // ALREADY has 7523 vectors at embedding_dim=384 with a fingerprint naming
  // the old vendored MiniLM path, so the count assertion passes today, before
  // any drain, and would pass even if the drain wrote nothing. The vec_meta
  // assertions below attribute the vectors to the NEW provider: a store still
  // on 384d or the vendored fingerprint cannot satisfy them.
  //
  // MERGE-gated: a drain that writes REAL vectors needs the working local
  // embedding provider, which does not exist until this branch is merged and
  // the live migration has run.
  mergeGate()
  const count = await liveVectorCount()
  assert.ok(count !== null && count > 0,
    "bounded drain wrote no vectors (node_vectors_rowids empty)")
  // Attribute the vectors to the new provider via vec_meta, read through the
  // read-only helper (never read-write).
  const drainDim = await sqliteRo(
    "SELECT value FROM vec_meta WHERE key = 'embedding_dim'")
  assert.equal(drainDim, String(LOCAL_DIMENSIONS),
    "vec_meta embedding_dim is not the local " + LOCAL_DIMENSIONS
    + `d (got ${JSON.stringify(drainDim)}): the store is still on the old`
    + " dimension and the count above is not from the new drain")
  const drainFpRaw = await sqliteRo(
    "SELECT value FROM vec_meta WHERE key = 'embedding_fingerprint'")
  assert.ok(drainFpRaw !== "", "vec_meta has no embedding_fingerprint row")
  let drainFp
  try {
    drainFp = JSON.parse(drainFpRaw)
  } catch (err) {
    assert.fail(`embedding_fingerprint is not JSON: ${drainFpRaw} (${err.message})`)
  }
  assert.equal(drainFp.provider, LOCAL_PROVIDER,
    "embedding_fingerprint provider is not the local provider: the vectors"
    + " predate the migration")
  assert.ok(typeof drainFp.model === "string" && drainFp.model.includes(LOCAL_MODEL),
    "embedding_fingerprint does not name the Qwen model " + LOCAL_MODEL
    + ` (got ${JSON.stringify(drainFp.model)}): the vectors predate the migration`)
})

test("post: full backfill converges and the queue drains", async () => {
  // Regression this catches: the backfill stalls with pending rows left in the
  // queue, so vectors never converge to the node count. Criterion 7.
  //
  // The ratified completion check is `kin embed plan --stale --json`: "--stale"
  // means nodes missing CURRENT embedding metadata, so a converged store
  // reports nodes 0. Measured 2026-12-09, the human output prints "Nodes: N"
  // with no word "stale", so the old prose regex could never match; the JSON
  // plan is the machine-stable channel. Measured too: no embed_queue table
  // exists, but the JSON plan reports queue_pending, the real queue observable,
  // so that replaces the dead table-existence check.
  //
  // MERGE-gated: convergence of a 1024d backfill is a post-migration,
  // post-merge live-store property; pre-merge there is no local provider to
  // backfill with.
  mergeGate()
  // Read-only plan against the live store: no writes, no drain. Fails if the
  // command errors, its JSON changes shape, or any count is nonzero.
  let planOut
  try {
    const planRes = await run("kin",
      ["embed", "plan", "--stale", "--json", "--config", KIN_CONFIG])
    planOut = planRes.stdout
  } catch (err) {
    assert.fail(`kin embed plan --stale --json failed against the live store: ${err.message}`)
  }
  let planObj
  try {
    planObj = JSON.parse(planOut)
  } catch (err) {
    assert.fail("kin embed plan --json output is not JSON (format change?): "
      + JSON.stringify(String(planOut).slice(0, 300)))
  }
  assert.equal(planObj.nodes, 0,
    `backfill not converged: plan reports ${planObj.nodes} nodes missing`
    + " current embedding metadata (unconverged backfill)")
  assert.equal(planObj.queue_pending, 0,
    `queue not drained: plan reports ${planObj.queue_pending} pending`
    + " queue entries (undrained queue)")
  let planFp
  try {
    planFp = JSON.parse(planObj.fingerprint)
  } catch (err) {
    assert.fail(`plan fingerprint is not JSON: ${JSON.stringify(String(planObj.fingerprint).slice(0, 300))}`)
  }
  assert.equal(planFp.dimensions, LOCAL_DIMENSIONS,
    `plan fingerprint dimensions is ${planFp.dimensions}, expected ${LOCAL_DIMENSIONS}:`
    + " the plan is not attributed to the local model")
  assert.ok(String(planFp.model).includes(LOCAL_MODEL),
    `plan fingerprint model is ${JSON.stringify(planFp.model)}, expected it to include`
    + ` ${LOCAL_MODEL}: a store still on the old embedding model cannot satisfy this`)
  const vectors = await liveVectorCount()
  const nodes = Number(await sqliteRo("SELECT count(*) FROM nodes"))
  assert.ok(vectors !== null && vectors > 0, "backfill produced no vectors")
  assert.ok(vectors <= nodes, `more vectors (${vectors}) than nodes (${nodes}): not converged`)
})

test("post: calibration runs after backfill and the uncalibrated warning stays gone", async () => {
  // Regression this catches: calibration skipped or run before backfill, so
  // the "uncalibrated" warning returns on every query. Criterion 8.
  //
  // The calibration record lives in the generic `meta` table (NOT `vec_meta`)
  // under a provider-scoped key, value JSON with calibrated_at /
  // corpus_node_count / embedding_count.
  //
  // MERGE-gated: calibration runs on real local embeddings, so the record and
  // the warning-free search output only exist after the merge and the live
  // migration.
  mergeGate()
  // The key contains colons and slashes; it is safe inside a single-quoted
  // SQL literal (metaValue quotes it) and must be read with that exact key.
  const calKey = `grounding.calibration.${LOCAL_PROVIDER}:${LOCAL_MODEL}`
  const record = await metaValue(DB, calKey)
  assert.ok(record !== null && record !== undefined,
    `no calibration record in meta under key ${calKey}`)
  const cal = JSON.parse(record)
  assert.ok(cal.calibrated_at, "calibration record has no calibrated_at")
  assert.ok(Number(cal.corpus_node_count) > 0,
    `calibration corpus_node_count is not positive: ${cal.corpus_node_count}`)
  assert.ok(Number(cal.embedding_count) > 0,
    `calibration embedding_count is not positive: ${cal.embedding_count}`)
  // A history entry is written alongside the current record.
  // sqliteRo returns a trimmed string; guard before splitting so a missing
  // value fails with a named reason instead of a TypeError mid-test.
  // kindex names history rows by inserting "history." after "calibration." and
  // appending ".<ISO-8601 timestamp>" to the model path, so the prefix is the
  // current key with "history." spliced in, derived from the same constants.
  // The matched key is the prefix plus a "." and a timestamp suffix, so a
  // sibling model name that merely shares the prefix (e.g. the same model id
  // with a version suffix) cannot satisfy it.
  const histPrefix = `grounding.calibration.history.${LOCAL_PROVIDER}:${LOCAL_MODEL}`
  const histKeys = await sqliteRo(
    "SELECT key FROM meta WHERE key LIKE 'grounding.calibration.history.%'")
  assert.ok(typeof histKeys === "string" && histKeys.length > 0,
    "no calibration history keys found in meta "
    + `(expected rows under 'grounding.calibration.history.%', got ${JSON.stringify(histKeys)})`)
  const history = histKeys.split("\n").map((l) => l.trim()).filter(Boolean)
  assert.ok(history.some((k) => k.startsWith(histPrefix + ".")),
    `no calibration history entry for ${histPrefix} (found: ${history.join(", ") || "none"})`)
  // The uncalibrated warning must be gone from real search output.
  const { stdout, stderr } = await run("kin", [
    "search", "calibration warning check", "--config", KIN_CONFIG,
  ])
  const out = `${stdout}\n${stderr}`
  assert.doesNotMatch(out, /uncalibrated/i,
    "search output still contains the uncalibrated warning")
})

// Criterion 9's target: the node the orchestrator verified as the long,
// semantically-retrieved target. Its id is asserted by identity, never inferred
// from result size, and its content is read from the database rather than
// hardcoded.
const SEMANTIC_TARGET_ID = "e254b507a72b"
const SEMANTIC_QUERY =
  "who sits at the top of the standings and what gets recomputed on a timer rather than live"
// The query's distinctive terms. None of them occur in the target's content, so
// retrieving it cannot be keyword overlap.
const SEMANTIC_TERMS = ["standings", "recomputed", "timer", "live"]

test("post: a no-shared-words query retrieves its target, incl. one over 1500 chars", async () => {
  // Regression this catches: retrieval falls back to keyword overlap, so a
  // semantically-matching query with zero shared tokens misses its node, and
  // long (>1500 char) targets are dropped by a bad chunking path. Criterion 9.
  //
  // MERGE-gated: semantic retrieval over the live store needs the local
  // provider's 1024d vectors, which exist only after the merge and migration.
  mergeGate()
  // (b) The target exists and its STORED content is over 1,500 chars, measured
  // from the database. A missing node fails here naming its id.
  const content = await sqliteRo(
    `SELECT length(content) FROM nodes WHERE id = '${SEMANTIC_TARGET_ID}'`)
  assert.ok(content !== "" && content !== "0",
    `target node ${SEMANTIC_TARGET_ID} not found in ${DB}; `
    + "criterion 9's verified long target is missing")
  const contentLen = Number(content)
  assert.ok(contentLen > 1500,
    `target node ${SEMANTIC_TARGET_ID} content is ${contentLen} chars, `
    + "not the >1500-char long target criterion 9 requires")
  // (c) Zero-overlap: none of the query's distinctive terms appear in the
  // target's content, so a retrieval is semantic rather than keyword.
  const text = await sqliteRo(
    `SELECT content FROM nodes WHERE id = '${SEMANTIC_TARGET_ID}'`)
  const lower = text.toLowerCase()
  // Word-boundary match: substring matching would flag "live" inside
  // "deliver"/"restore" and turn this red for a non-reason.
  const shared = SEMANTIC_TERMS.filter((w) =>
    new RegExp(`\\b${w}\\b`).test(lower))
  assert.deepEqual(shared, [],
    `target node ${SEMANTIC_TARGET_ID} shares query terms ${shared.join(", ")}; `
    + "retrieval would be keyword overlap, not semantic")
  // (a) The target id is among the top 20 results for the paraphrase query.
  // The verified retrieval puts the target at position 17 of 20 — a low rank,
  // so this assertion guards presence only, not ranking quality.
  const { stdout } = await run("kin", [
    "search", SEMANTIC_QUERY, "--json", "--top-k", "20", "--config", OPENCODE_CONFIG,
  ])
  const results = JSON.parse(stdout)
  assert.ok(Array.isArray(results) && results.length > 0,
    `query ${JSON.stringify(SEMANTIC_QUERY)} retrieved nothing`)
  const top = results.slice(0, 20)
  // Match on the serialized result so the assertion holds whichever key kindex
  // keys its JSON rows by; the id string is unique enough that a match is a
  // match on the target node.
  const rendered = top.map((r) => JSON.stringify(r))
  assert.ok(rendered.some((r) => r.includes(SEMANTIC_TARGET_ID)),
    `target node ${SEMANTIC_TARGET_ID} not retrieved in the top ${top.length} `
    + `results for ${JSON.stringify(SEMANTIC_QUERY)}`)
})

test("post: kin cron weight decay survives mixed naive-local and Z timestamps", async () => {
  // Regression this catches (criterion 13): apply_weight_decay reads a naive
  // local clock (store.py:4066, `now = datetime.now()`) while some writers store
  // node timestamps as UTC with a "Z" suffix, which parses as offset-aware. The
  // `max(base, row_prev)` comparison at store.py:4141 then raises TypeError and
  // aborts the ENTIRE `kin cron` maintenance pass, skipping hygiene, archival,
  // watch expiry, capture pruning, and dream dedup. The repo patch
  // (patches/kindex-decay-tz-normalize.patch) folds every parsed timestamp to
  // naive local, so the mixed-format store decays without raising.
  //
  // The falsifier is real: run the same call against an UNPATCHED build and it
  // raises TypeError at store.py:4141; the patched build returns a non-zero
  // decay count (the orchestrator observed 7820). This test proves the fix
  // TOLERATES the mixed formats, not that the data was cleaned — the fixture is
  // a `.backup` COPY of the live store that still contains the Z-suffixed rows,
  // and those rows must remain present for the check to mean anything.
  //
  // The live store is opened read-only and copied via sqlite3's `.backup`
  // (never cp, never a write); nothing here mutates the live store.
  //
  // POST only, NOT merge-gated: apply_weight_decay is pure timestamp
  // arithmetic on the nodes table — it loads no embedding model, reads no
  // vec_meta, and the fixture is a copy of the CURRENT (pre-migration) store,
  // so it needs no local embedding provider.
  postGate()

  // (1) A unique directory under the opencode temp area holds the copy, so the
  // Store's data_dir override can never resolve back to the live store.
  const dir = await mkdtemp(join(TMP, "opencode", "kindex-decay-tz-"))
  const copy = join(dir, "kindex.db")
  // Consistent online snapshot: sqlite3's `.backup` dot-command, with the source
  // connection opened read-only so the copy cannot write the live store.
  try {
    await backupLiveStore(copy, "criterion 13 fixture")
  } catch (err) {
    assert.fail(`criterion 13 fixture: ${err.message}`)
  }

  // (2) The COPY must still carry the Z-suffixed rows: they are the trigger.
  // If they are gone the check would pass on a cleaned store and prove nothing.
  let zRows
  let zRaw = ""
  try {
    const { stdout } = await run("sqlite3",
      ["-readonly", `file:${copy}?mode=ro`, "SELECT count(*) FROM nodes WHERE last_accessed LIKE '%Z'"])
    zRaw = stdout.trim()
    zRows = Number(zRaw)
  } catch (err) {
    assert.fail(`criterion 13 fixture: cannot read the copied store ${copy}: ${err.message}`)
  }
  assert.ok(Number.isFinite(zRows) && zRows > 0,
    "criterion 13 fixture lost its trigger rows: the copied store "
    + `${copy} has ${zRaw || "no"} nodes whose last_accessed ends in 'Z', so `
    + "the mixed naive/UTC condition this check guards is not present and a "
    + "pass would be meaningless")

  // (3) Run apply_weight_decay against the COPY through the BUILT kindex
  // package. The `nix develop .#kindex` dev shell carries the derivation's
  // python and its propagated libraries but NOT the kindex package itself —
  // kindex lives only in the built package output at
  // <out>/lib/python3.13/site-packages (the same asymmetry ACCEPTANCE.md
  // records in the criterion 2 gap note). So we resolve the built output path
  // and put it on PYTHONPATH, keeping the dev shell only for its propagated
  // libraries (sqlite bindings, numpy): the check then exercises the artifact
  // the flake's patches are applied to, which is strictly stronger than a dev
  // shell that cannot import kindex at all.
  //
  // Note this is the mirror of the criterion 2 probe above, which imports
  // sentence_transformers and so must NOT put the package output on PYTHONPATH:
  // that probe runs in the dev shell, whose propagated closure is the only
  // place sentence_transformers resolves.
  // The snippet must THROW on any exception: no try/except, so a
  // TypeError from the unpatched comparison path exits non-zero rather than
  // being swallowed into a fake pass. It is written to a file (not `-c`) so
  // the bash -c command line stays free of the snippet's quoting.
  let outPath
  try {
    outPath = await kindexOutPath("criterion 13 fixture")
  } catch (err) {
    assert.fail(`criterion 13 fixture: ${err.message}`)
  }
  const py = `
from kindex.config import load_config
from kindex.store import Store
cfg = load_config(${JSON.stringify(OPENCODE_CONFIG)})
cfg.data_dir = ${JSON.stringify(dir)}
store = Store(cfg)
print(store.apply_weight_decay())
`
  const pyFile = join(dir, "decay_probe.py")
  await writeFile(pyFile, py)
  // The helper's own command/stderr detail is kept, prefixed with the
  // criterion-specific message naming the regression this run detects.
  let stdout, stderr
  try {
    ({ stdout, stderr } = await runKindexPy(outPath, pyFile,
      "criterion 13: apply_weight_decay() raised on the mixed naive-local/UTC "
      + "fixture store (this is the kin cron abort)"))
  } catch (err) {
    assert.fail(err.message)
  }
  // (4) The printed decay count must be parseable and greater than zero.
  const out = String(stdout).trim()
  const match = out.match(/(\d+)/)
  assert.ok(match,
    "criterion 13: could not parse a decay count from the run's stdout "
    + `(expected apply_weight_decay() to print an integer)\n`
    + `stderr: ${stderr}\nstdout: ${out}`)
  const decayed = Number(match[1])
  assert.ok(decayed > 0,
    "criterion 13: apply_weight_decay() returned 0 on the fixture store, so no "
    + `node was decayed and the maintenance pass is not proven to work `
    + `(stdout: ${JSON.stringify(out)})`)
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

test("post: graph hygiene archives a low-weight orphan carrying a UTC timestamp", async () => {
  // Regression this catches (criterion 13, hygiene site): _graph_hygiene
  // compares a naive-local `stale_cutoff` against each orphan's `updated_at`,
  // which some writers store as UTC with a "Z" suffix. `datetime.fromisoformat`
  // parses that as offset-aware and the `updated_dt < stale_cutoff` comparison
  // at daemon.py:804 raises TypeError, aborting graph hygiene so stale orphans
  // are never archived. The repo patch (patches/kindex-decay-tz-normalize.patch)
  // folds the parsed value to naive local, so hygiene archives the orphan.
  //
  // Falsifier: run the same fixture against an UNPATCHED build and
  // _graph_hygiene raises `TypeError: can't compare offset-naive and
  // offset-aware datetimes` at daemon.py:804 (it appears in the probe's
  // stderr); the PATCHED build returns {'archived': 1, ...}. The trigger is
  // constructed on a `.backup` COPY only: an orphan (all edges deleted) with
  // weight 0.05 (below the weight < 0.15 guard) carrying a real Z-stamped
  // updated_at. The live store is opened read-only and never mutated.
  //
  // POST only, NOT merge-gated: _graph_hygiene is pure timestamp/weight
  // arithmetic on nodes and edges — it loads no embedding model and reads no
  // vec_meta, and the fixture is a copy of the CURRENT (pre-migration) store,
  // so it needs no local embedding provider.
  postGate()

  // (1) A unique directory under the opencode temp area holds the copy, so the
  // Store's data_dir override can never resolve back to the live store.
  const dir = await mkdtemp(join(TMP, "opencode", "kindex-hygiene-tz-"))
  const copy = join(dir, "kindex.db")
  // Consistent online snapshot via sqlite3's `.backup`, source opened read-only.
  try {
    await backupLiveStore(copy, "criterion 13 hygiene fixture")
  } catch (err) {
    assert.fail(`criterion 13 hygiene fixture: ${err.message}`)
  }

  // (2) The COPY must carry an ACTIVE node whose updated_at ends in 'Z': that
  // real timestamp is the trigger. If none exists the fixture lost its trigger
  // rows and the mixed naive/UTC condition is absent, so FAIL (never skip) — a
  // pass on a store with no Z rows would prove nothing.
  let zId = ""
  let zStamp = ""
  try {
    const { stdout } = await run("sqlite3",
      ["-readonly", `file:${copy}?mode=ro`,
        "SELECT id, updated_at FROM nodes "
        // ORDER BY updated_at picks the OLDEST Z node: hygiene only archives
        // orphans not updated in 30+ days, so an unordered LIMIT 1 could pick a
        // recent Z node and make `archived` 0 — a fixture false red.
        + "WHERE updated_at LIKE '%Z' AND status='active' "
        + "ORDER BY updated_at LIMIT 1"])
    const line = stdout.trim().split("\n").filter(Boolean)[0] || ""
    const parts = line.split("|")
    zId = (parts[0] || "").trim()
    zStamp = (parts[1] || "").trim()
  } catch (err) {
    assert.fail(`criterion 13 hygiene fixture: cannot read the copied store `
      + `${copy}: ${err.message}`)
  }
  assert.ok(zId !== "" && zStamp.endsWith("Z"),
    "criterion 13 hygiene fixture lost its trigger rows: the copied store "
    + `${copy} has no active node whose updated_at ends in 'Z', so the mixed `
    + "naive-local/UTC condition graph hygiene must tolerate is not present and "
    + "a pass would be meaningless")

  // (3) Construct the trigger ON THE COPY ONLY: delete every edge touching the
  // node (making it an orphan) and set weight 0.05 (below the weight < 0.15
  // stale guard), status active, type concept (not a lifecycle type hygiene
  // skips). This is what makes _graph_hygiene reach the naive/UTC comparison.
  try {
    await run("sqlite3", [copy,
      `DELETE FROM edges WHERE from_id='${zId}' OR to_id='${zId}';\n`
      + `UPDATE nodes SET weight=0.05, status='active', type='concept' `
      + `WHERE id='${zId}';\n`])
  } catch (err) {
    assert.fail(`criterion 13 hygiene fixture: failed to construct the orphan `
      + `trigger on the copy ${copy} for node ${zId}: ${err.message}`)
  }

  // (4) Run _graph_hygiene against the COPY through the BUILT kindex package
  // (same PYTHONPATH mechanism as the decay test: the package output goes on
  // PYTHONPATH inside the dev shell). The snippet must THROW on any exception:
  // no try/except, so the unpatched TypeError exits non-zero into stderr.
  const outPath = await kindexOutPath("criterion 13 hygiene fixture")
  const py = `
from kindex.config import load_config
from kindex.store import Store
import kindex.daemon
cfg = load_config(${JSON.stringify(OPENCODE_CONFIG)})
cfg.data_dir = ${JSON.stringify(dir)}
store = Store(cfg)
print(kindex.daemon._graph_hygiene(store))
`
  const pyFile = join(dir, "hygiene_probe.py")
  await writeFile(pyFile, py)
  let stdout, stderr
  try {
    ({ stdout, stderr } = await runKindexPy(outPath, pyFile,
      "criterion 13 hygiene: _graph_hygiene() raised on the mixed naive-local/UTC "
      + "orphan fixture (this is the graph-hygiene abort; under an unpatched "
      + "build daemon.py:804 raises TypeError: can't compare offset-naive and "
      + "offset-aware datetimes here)"))
  } catch (err) {
    assert.fail(err.message)
  }
  // (5) The printed result dict must parse and report archived >= 1.
  const out = String(stdout).trim()
  let result
  try {
    result = JSON.parse(out.replace(/'/g, "\""))
  } catch {
    assert.fail("criterion 13 hygiene: could not parse the _graph_hygiene result "
      + `from the run's stdout (expected a dict like {'archived': N, 'linked': M})\n`
      + `stderr: ${stderr}\nstdout: ${JSON.stringify(out)}`)
  }
  const archived = Number(result && result.archived)
  assert.ok(Number.isFinite(archived) && archived >= 1,
    "criterion 13 hygiene: _graph_hygiene() archived "
    + `${JSON.stringify(result && result.archived)} orphan(s) on the fixture `
    + `store, expected >= 1: the low-weight Z-stamped orphan ${zId} `
    + `(updated_at ${zStamp}) was not archived, so the stale-orphan archival `
    + `path is not proven to tolerate the mixed formats (result: ${out})`)
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})
