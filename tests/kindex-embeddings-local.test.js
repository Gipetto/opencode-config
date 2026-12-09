import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"

const run = promisify(execFile)

// Absolute paths: this migration touches the live user config, launchd job, and
// database, not a fixture. The checks read those real locations read-only.
// REPO is derived from this file's own location (the parent of `tests/`) so the
// checks keep working after the branch is merged and the scratch worktree is
// gone. A wrong derivation fails here, naming the path, not as eleven ENOENTs.
const REPO = fileURLToPath(new URL("..", import.meta.url))
assert.ok(existsSync(join(REPO, "flake.nix")),
  `derived REPO ${REPO} has no flake.nix; test file is not inside <repo>/tests/`)
const FLAKE = join(REPO, "flake.nix")
// The vendored model lives in the MAIN checkout at this exact absolute path,
// never under the worktree. The embedding fingerprint hashes the configured
// model string, so test and production must name the identical path; a
// different path changes the store's identity and forces a second table
// rebuild. File-local: every check in this file shares this one constant; no
// module outside the test imports it.
const VENDOR = "/Users/shawn/.config/opencode/vendor/all-MiniLM-L6-v2"
const KIN_CONFIG = "/Users/shawn/.config/kindex/kin.yaml"
const OPENCODE_CONFIG = "/Users/shawn/.config/kindex/opencode.yaml"
const DB = "/Users/shawn/.kindex/kindex.db"
const NIGHTLY_LOG = "/Users/shawn/.local/state/kindex/nightly.log"
const NIGHTLY_BIN = join(REPO, "bin/kindex-nightly")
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

// The migration target values. These come from ACCEPTANCE.md and the kindex
// source (PROVIDER_DEFAULTS["local"]: model all-MiniLM-L6-v2, dimensions 384;
// embedding_strategy accepts "single"), never from the config under test.
const LOCAL_PROVIDER = "local"
const LOCAL_DIMENSIONS = 384
const LOCAL_STRATEGY = "single"
const VENDOR_MODEL = "all-MiniLM-L6-v2"

// Required files in a complete sentence-transformers model directory.
const VENDOR_MANIFEST = [
  "config.json",
  "config_sentence_transformers.json",
  "modules.json",
  "sentence_bert_config.json",
  "tokenizer.json",
  "tokenizer_config.json",
  "vocab.txt",
  join("1_Pooling", "config.json"),
]
// Weights file: either safetensors (preferred) or pytorch_model.bin.
const VENDOR_WEIGHTS = ["model.safetensors", "pytorch_model.bin"]

const read = (path) => readFile(path, "utf8")

// Minimal YAML scalar reader for the flat `embedding:` block used by both
// configs. Avoids a YAML dependency; the config layout is one-key-per-line.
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

// Runs sqlite3 against the real DB strictly read-only (file:...?mode=ro).
// No UPDATE/DELETE/DROP/INSERT ever reaches this.
async function sqliteRo(sql) {
  const uri = `file:${DB}?mode=ro`
  const { stdout } = await run("sqlite3", ["-readonly", uri, sql])
  return stdout.trim()
}

// Counts rows in the vec0 virtual table via its shadow rowid table, which is
// the reliable way to count vec0 contents (the virtual table itself resists a
// bare COUNT on some sqlite-vec builds).
async function vectorCount() {
  const hasShadow = await sqliteRo(
    "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='node_vectors_rowids'",
  )
  if (hasShadow !== "1") return null // table absent -> no vectors written yet
  const n = await sqliteRo("SELECT count(*) FROM node_vectors_rowids")
  return Number(n)
}

// Reads the real DB read-only through a python sqlite3 connection with the
// sqlite-vec extension loaded the same way production loads it (vectors.py
// loads it via sqlite_vec.load). Runs inside `nix develop .#kindex`, where the
// sqlite-vec package is on the environment — the same invocation shape as the
// passing model-load probe. This is how a vec0 virtual table (node_vectors)
// becomes readable; without the loaded extension the query fails, which is the
// point of the check (criterion 5).
//
// NO FALLBACK: if the nix invocation exits non-zero or its stdout is not
// parseable JSON, this THROWS naming the command and the stderr. It must never
// degrade to the plain sqlite3 CLI, which has no vec0 module; a silent
// degradation would let the test judge the weaker mechanism and report a
// false "module missing" failure.
async function sqliteRoVec(sqlitePy) {
  const argv = ["nix", "develop", ".#kindex", "--command", "python3", "-c", sqlitePy]
  let stdout, stderr
  try {
    const r = await run(argv[0], argv.slice(1), { cwd: REPO, timeout: 900_000 })
    stdout = r.stdout
    stderr = r.stderr
  } catch (err) {
    throw new Error(
      `sqliteRoVec: command failed (non-zero exit): ${JSON.stringify(argv)}\n`
      + `stderr: ${err.stderr || err.message}`)
  }
  const out = stdout.trim()
  let parsed
  try {
    parsed = JSON.parse(out)
  } catch {
    throw new Error(
      `sqliteRoVec: output is not parseable JSON: ${JSON.stringify(argv)}\n`
      + `stderr: ${stderr}\nstdout: ${out}`)
  }
  return parsed
}

// Resolves the built kindex package output path. A failure here is a BUILD
// blocker, kept distinct from a probe failure. Returns the /nix/store path.
async function kindexOutPath(label) {
  let outPath
  try {
    const r = await run("nix", ["build", "--no-link", "--print-out-paths", ".#kindex"],
      { cwd: REPO, timeout: 900_000 })
    outPath = r.stdout.trim()
  } catch (err) {
    assert.fail(`${label}: \`nix build --no-link --print-out-paths .#kindex\` `
      + `failed, so the built package output the patches are applied to is `
      + `unavailable: ${err.stderr || err.message}`)
  }
  assert.ok(outPath !== "" && outPath.includes("/nix/store/"),
    `${label}: \`nix build --no-link --print-out-paths .#kindex\` produced no `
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
// file:...?mode=ro`) so the copy can never write /Users/shawn/.kindex/kindex.db.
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

// Reads a single scalar from the real DB's `meta` table (kindex's generic
// key/value store, distinct from the vec0-adjacent `vec_meta`). Read-only.
// Returns null (not undefined/empty-ambiguous) when no row matches; sqlite3
// prints NULL as an empty string, so an empty result cannot be told apart
// from an empty stored value — callers assert non-null before parsing.
async function metaValue(key) {
  const stmt = "SELECT value FROM meta WHERE key='" + key.replace(/'/g, "''") + "'"
  const v = await sqliteRo(stmt)
  return v === "" ? null : v
}

// ---------------------------------------------------------------------------
// readonly suite — safe now. Every test here must FAIL today (migration not
// done) and pass after. None touch the database for writing; DB reads are
// mode=ro only.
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

test("readonly: vendored model directory is complete", async () => {
  // Regression this catches: a partially-copied or missing vendor tree, so the
  // model resolves to a hub download (offline -> fail) or a half-config load.
  // Criterion 2 (manifest half).
  for (const rel of VENDOR_MANIFEST) {
    let missing = false
    try {
      await access(join(VENDOR, rel))
    } catch {
      missing = true
    }
    assert.ok(!missing, `${rel} missing from vendored model`)
  }
  const weights = VENDOR_WEIGHTS.filter((w) => existsSync(join(VENDOR, w)))
  assert.ok(weights.length > 0,
    `no weights file (${VENDOR_WEIGHTS.join(" or ")}) in vendored model`)
  const size = (await stat(join(VENDOR, weights[0]))).size
  assert.ok(size > 1_000_000, "vendored weights file is implausibly small (placeholder?)")
})

test("readonly: vendored model loads from its path and encodes text", async () => {
  // Regression this catches: the path is passed as model_name_or_path but the
  // directory is not actually loadable (bad config, mismatched tokenizer), so
  // _embed_local returns None and every capture silently loses its vector.
  // Proven BEFORE anything touches the DB. Criterion 2 (load half).
  //
  // This test is the point where the criterion 1 BUILD GATE is actually
  // exercised: sentence-transformers and its dependency closure exist only in
  // the kindex nix derivation (flake.nix:103-116), never in the ambient
  // python3, so the probe must run inside `nix develop .#kindex`. That is the
  // mechanism used because the dependencies are propagated inputs, not part of
  // the package output's site-packages. First run may take minutes: the torch
  // closure is large and torch's import is slow on first run. Per ACCEPTANCE
  // gaps, criterion 2 cannot be evaluated before criterion 1's build succeeds
  // — ordered, not independent.
  const py = `
import sys
from sentence_transformers import SentenceTransformer
m = SentenceTransformer(${JSON.stringify(VENDOR)}, local_files_only=True)
v = m.encode("kindex local embedding probe", normalize_embeddings=True)
print(len(v))
`
  // Resolve the built kindex output. A failure here is a BUILD blocker, kept
  // distinct from a model-load failure so the two causes never conflate.
  let outPath
  try {
    const r = await run("nix", ["build", "--no-link", "--print-out-paths", ".#kindex"],
      { cwd: REPO, timeout: 900_000 })
    outPath = r.stdout.trim()
  } catch (err) {
    assert.fail(`kindex build is the blocker: nix build .#kindex failed, `
      + `cannot evaluate the model-load probe: ${err.message}`)
  }
  assert.ok(outPath, "nix build printed no out path for .#kindex")
  // The probe runs in `nix develop .#kindex`, not against the package output's
  // site-packages: sentence-transformers and its dependencies are propagated
  // inputs of the derivation, so <out>/lib/python3.13/site-packages holds only
  // kindex and its .dist-info and a PYTHONPATH pointing there can never
  // resolve sentence_transformers. The dev shell is where the propagated
  // closure is actually on the environment.
  let out
  try {
    const r = await run("nix",
      ["develop", ".#kindex", "--command", "python3", "-c", py],
      { cwd: REPO, timeout: 900_000 })
    out = r.stdout.trim()
  } catch (err) {
    assert.fail(`model failed to load/encode from vendor path: ${err.message}`)
  }
  assert.equal(out, String(LOCAL_DIMENSIONS),
    `model encoded ${out} dims, expected ${LOCAL_DIMENSIONS}`)
})

test("readonly: kin.yaml reports local, 384, single", async () => {
  // Regression this catches: kin.yaml left on voyage/1024/contextual, so CLI
  // runs keep calling the remote provider. Criterion 3 (kin.yaml half).
  const block = embeddingBlock(await read(KIN_CONFIG))
  assert.ok(block, "kin.yaml has no embedding: block")
  assert.equal(block.provider, LOCAL_PROVIDER, "kin.yaml embedding.provider is not local")
  assert.equal(Number(block.dimensions), LOCAL_DIMENSIONS, "kin.yaml embedding.dimensions is not 384")
  assert.equal(block.strategy, LOCAL_STRATEGY, "kin.yaml embedding.strategy is not single")
  // The model must point at the vendored dir (the load mechanism per ACCEPTANCE).
  assert.ok(block.model && block.model.includes(VENDOR_MODEL),
    "kin.yaml embedding.model does not name the vendored model")
})

test("readonly: opencode.yaml reports local, 384, single", async () => {
  // Regression this catches: opencode.yaml (used by the plugin/nightly) left
  // on voyage, so agent capture and nightly runs diverge from the CLI.
  // Criterion 3 (opencode.yaml half).
  const block = embeddingBlock(await read(OPENCODE_CONFIG))
  assert.ok(block, "opencode.yaml has no embedding: block")
  assert.equal(block.provider, LOCAL_PROVIDER, "opencode.yaml embedding.provider is not local")
  assert.equal(Number(block.dimensions), LOCAL_DIMENSIONS, "opencode.yaml embedding.dimensions is not 384")
  assert.equal(block.strategy, LOCAL_STRATEGY, "opencode.yaml embedding.strategy is not single")
  assert.ok(block.model && block.model.includes(VENDOR_MODEL),
    "opencode.yaml embedding.model does not name the vendored model")
})

test("readonly: a command with no explicit config resolves to local", async () => {
  // Regression this catches: the default config path is not picked up, so a
  // bare `kin` run falls back to the built-in voyage default (config is None
  // -> voyage in _resolve_embedding_config). Criterion 3 (default-resolve half).
  // Strongest static proxy: the auto-discovered config (kin.yaml, the CLI's
  // default location) is the one that reports local.
  const block = embeddingBlock(await read(KIN_CONFIG))
  assert.ok(block, "kin.yaml (default config) has no embedding: block")
  assert.equal(block.provider, LOCAL_PROVIDER,
    "no-explicit-config default (kin.yaml) does not resolve to local")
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
  const journal = await sqliteRo("PRAGMA journal_mode")
  assert.match(journal, /wal|delete|memory/i, "database is not a readable sqlite file")
  // The resolved DB must be the intended main graph, NOT the quizstreak profile
  // store. A path comparison proves nothing (two literals that cannot collide),
  // so discriminate on store CONTENT: the main graph carries roughly 7,500
  // vector rows in node_vectors_rowids, the quizstreak profile store roughly
  // 970. A resolved store in the profile-store range is the wrong database.
  const mainTables = await sqliteRo(
    "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='nodes'")
  assert.equal(mainTables, "1",
    `resolved database ${DB} has no 'nodes' table; not the intended main kindex graph`)
  const shadow = await sqliteRo(
    "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='node_vectors_rowids'")
  assert.equal(shadow, "1",
    `resolved database ${DB} has no 'node_vectors_rowids' shadow table; `
    + "cannot confirm it is the main graph rather than a profile store")
  const vectorRows = Number(await sqliteRo("SELECT count(*) FROM node_vectors_rowids"))
  assert.ok(vectorRows > 5000,
    `resolved database ${DB} holds only ${vectorRows} vector rows: it looks like `
    + "the quizstreak profile store (~970 rows), not the main kindex graph (~7,500)")
  // A verified backup must exist and pass PRAGMA integrity_check. The
  // orchestrator's backups are DIRECTORIES named kindex-db-backup-*/ each
  // holding kindex.db (the migration snapshot), not flat files; the post
  // suite's .backup re-derives a fresh consistent copy of the live DB.
  const backupDir = join(process.env.TMPDIR || "/tmp", "opencode")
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

test("readonly: cache is warmed before the change reaches main", async () => {
  // Regression this catches: the change merges with a cold model cache, so the
  // first agent embed pays the load cost and stalls tooling. Criterion 11 is
  // an ordering claim; per the amended criterion its static proxy is that the
  // vendored model directory is populated AND the active kindex config names
  // that exact path (see ACCEPTANCE.md criterion 11).
  assert.ok(existsSync(join(VENDOR, "config.json")),
    "cache not warmed: vendored model config.json absent")
  const block = embeddingBlock(await read(OPENCODE_CONFIG))
  assert.ok(block !== null && typeof block.model === "string"
    && block.model.includes(VENDOR),
    `active kindex config does not name the vendored model path ${VENDOR}`)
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
  const dir = await mkdtemp(join(process.env.TMPDIR || "/tmp", "opencode", "kindex-lock-tz-"))
  const py = `
from kindex.store import active_lock
past = "2020-01-01T00:00:00.000000Z"
node = {"extra": {"lock": {"agent": "a", "acquired_at": past, "expires_at": past}}}
result = active_lock(node)
print("NONE" if result is None else "LOCK")
`
  const pyFile = join(dir, "lock_probe.py")
  await writeFile(pyFile, py)
  const outPath = await kindexOutPath("criterion 13 lock fixture")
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
// ---------------------------------------------------------------------------

const POST = process.env.KINDEX_MIGRATION_POST === "1"
function postGate() {
  if (!POST) {
    assert.fail("NOT RUN: post-migration check requires KINDEX_MIGRATION_POST=1 "
      + "(touches the database or runs a drain). This is not a pass.")
  }
}

test("post: pre-flight takes a verified consistent backup via .backup", async () => {
  // Regression this catches: a plain `cp` of a live WAL database, which yields
  // a torn/inconsistent snapshot. Only .backup is allowed. Criterion 4 (backup).
  postGate()
  const tmp = join(process.env.TMPDIR || "/tmp", "opencode", `kindex-backup-${Date.now()}.db`)
  // Consistent online snapshot via sqlite3's .backup dot-command, never cp.
  await new Promise((resolve, reject) => {
    const child = execFile("sqlite3", [DB], (err) => err ? reject(err) : resolve())
    child.stdin.write(`.backup ${tmp}\n`)
    child.stdin.end()
  })
  const { stdout } = await run("sqlite3", [tmp, "PRAGMA integrity_check"], { })
  assert.equal(stdout.trim(), "ok", "backup is not an integrity-clean sqlite database")
  await run("rm", ["-f", tmp]).catch(() => {})
})

test("post: node_vectors is a vec0 table at float[384] with a local vec_meta stamp", async () => {
  // Regression this catches: the table was rebuilt at the wrong dimension
  // (float[1024] left over from the remote provider) or vec_meta was never
  // re-stamped for the local model, so the store's identity is inconsistent.
  // Criterion 5's post-state.
  //
  // Post-migration the tables are NOT empty: kindex legitimately RECREATES
  // node_vectors at float[384] and RE-STAMPS vec_meta with the new
  // fingerprint. That re-stamp is the success signal, not a failure. The
  // criterion's point — reaching the vec0 virtual table through a connection
  // with sqlite-vec loaded — is demonstrated by reading the table's declared
  // dimension through such a connection (sqliteRoVec), which fails without the
  // extension.
  postGate()
  // node_vectors exists and declares float[384], not float[1024], and vec_meta
  // is readable — all through ONE python connection with sqlite-vec loaded the
  // same way production loads it (sqlite_vec.load; vectors.py:754-757), inside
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
  assert.match(decl, /float\[384\]/,
    `node_vectors is not declared float[384]: ${decl}`)
  assert.doesNotMatch(decl, /float\[1024\]/,
    "node_vectors still declares float[1024] (remote-provider leftover)")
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
  assert.equal(fpObj.dimensions, LOCAL_DIMENSIONS, "fingerprint dimensions is not 384")
  assert.equal(fpObj.strategy, LOCAL_STRATEGY, "fingerprint strategy is not single")
  assert.ok(typeof fpObj.model === "string" && fpObj.model.includes(VENDOR_MODEL),
    `fingerprint model does not name the vendored model: ${fpObj.model}`)
})

test("post: a small bounded drain writes real vectors", async () => {
  // Regression this catches: the drain runs but writes nothing (provider
  // returns None), so the queue never empties and search stays vectorless.
  // Criterion 6.
  postGate()
  const count = await vectorCount()
  assert.ok(count !== null && count > 0,
    "bounded drain wrote no vectors (node_vectors_rowids empty)")
})

test("post: full backfill converges and the queue drains", async () => {
  // Regression this catches: the backfill stalls with pending rows left in the
  // queue, so vectors never converge to the node count. Criterion 7.
  postGate()
  const pending = await sqliteRo(
    "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='embed_queue'")
  if (pending === "1") {
    const q = await sqliteRo("SELECT count(*) FROM embed_queue")
    assert.equal(Number(q), 0, `embed queue not drained: ${q} pending`)
  }
  const vectors = await vectorCount()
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
  postGate()
  // The key contains colons and slashes; it is safe inside a single-quoted
  // SQL literal (metaValue quotes it) and must be read with that exact key.
  const calKey = `grounding.calibration.${LOCAL_PROVIDER}:${VENDOR}`
  const record = await metaValue(calKey)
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
  // sibling model path that merely shares the prefix (e.g.
  // .../all-MiniLM-L6-v2-v2) cannot satisfy it.
  const histPrefix = `grounding.calibration.history.${LOCAL_PROVIDER}:${VENDOR}`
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
  postGate()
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
  // (never cp, never a write); nothing here mutates /Users/shawn/.kindex/kindex.db.
  postGate()

  // (1) A unique directory under the opencode temp area holds the copy, so the
  // Store's data_dir override can never resolve back to the live store.
  const dir = await mkdtemp(join(process.env.TMPDIR || "/tmp", "opencode", "kindex-decay-tz-"))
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
  // Note this is the mirror of the criterion 2 probe above (around line 272),
  // which imports sentence_transformers and so must NOT put the package output
  // on PYTHONPATH: that probe runs in the dev shell, whose propagated closure
  // is the only place sentence_transformers resolves.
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
  postGate()

  // (1) A unique directory under the opencode temp area holds the copy, so the
  // Store's data_dir override can never resolve back to the live store.
  const dir = await mkdtemp(join(process.env.TMPDIR || "/tmp", "opencode", "kindex-hygiene-tz-"))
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
})
