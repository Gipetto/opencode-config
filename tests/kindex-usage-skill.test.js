import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { promisify } from "node:util"

// Contract tests for the kindex-usage skill. Every expected value is a literal
// transcribed from ACCEPTANCE.md criteria 1-4 and the kindex write-tool argument
// contract; none is read out of the skill file. The skill is read as TEXT only.
//
// Red-missing while skills/kindex-usage/SKILL.md is absent (criteria 1-4).
const repo = join(dirname(fileURLToPath(import.meta.url)), "..")
const run = promisify(execFile)
const SKILL = "skills/kindex-usage/SKILL.md"

// Splits the leading `---` frontmatter block from the body.
function splitFrontmatter(md) {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  assert.ok(m, `${SKILL} has no leading --- frontmatter block`)
  return { front: m[1], body: m[2] }
}

async function skill() {
  const md = await readFile(join(repo, SKILL), "utf8")
  return splitFrontmatter(md)
}

// --- Criterion 1: file exists, name matches dir, one-line usage description --
test("criterion 1: SKILL.md exists with name kindex-usage and a one-line usage description", async () => {
  // Falsifier: file absent (red-missing); name missing or not "kindex-usage";
  // description missing, folded onto multiple lines, or empty.
  const { front } = await skill()
  const name = front.match(/^name:\s*(.+?)\s*$/m)
  assert.ok(name, `${SKILL} frontmatter has no \`name:\` key`)
  assert.equal(name[1].replace(/^["']|["']$/g, ""), "kindex-usage",
    "criterion 1: frontmatter name must match the directory name kindex-usage")
  const desc = front.match(/^description:\s*(.+)$/m)
  assert.ok(desc, `${SKILL} frontmatter has no \`description:\` key`)
  const value = desc[1].trim().replace(/^["']|["']$/g, "")
  assert.ok(value.length > 0, "criterion 1: description is empty")
  assert.doesNotMatch(value, /[\r\n]/,
    "criterion 1: description must be a single line")
  assert.match(value.toLowerCase(), /\buse (?:this |the )?skill\b|\bwhen(?:ever)?\b/,
    "criterion 1: description must name when to use the skill")
})

// --- Criterion 2: write-tool argument contract -------------------------------
test("criterion 2: body documents edit/add/link/supersede argument contract", async () => {
  // Falsifier: any tool's required keys missing from the body, or the body still
  // documents the wrong shape (edit with `action`/`text`, add with a tags list,
  // link with ids other than node_a/node_b, supersede without new_text).
  const { body } = await skill()
  const lower = body.toLowerCase()

  for (const key of ["node_id", "append"]) {
    assert.ok(lower.includes(key),
      `criterion 2: body never names \`${key}\` (edit takes node_id plus explicit field keys including append)`)
  }
  assert.match(body, /edit[^\n]*node_id|node_id[^\n]*edit/i,
    "criterion 2: body does not tie node_id to the edit tool")
  assert.match(lower, /edit[^\n]{0,160}(no|not|never|without)[^\n]{0,80}\baction\b/,
    "criterion 2: body must state edit has no `action` key")
  assert.match(lower, /edit[^\n]{0,160}(no|not|never|without)[^\n]{0,80}\btext\b/,
    "criterion 2: body must state edit has no `text` key")

  assert.match(lower, /\badd\b[^\n]{0,200}\btext\b/,
    "criterion 2: body does not document that add takes `text`")
  assert.match(lower, /\btags\b/,
    "criterion 2: body never names `tags`")
  assert.match(lower, /comma[^\n]{0,60}\btags\b|tags[^\n]{0,60}comma/,
    "criterion 2: body must state add's tags is a comma-separated string")

  for (const key of ["node_a", "node_b"]) {
    assert.ok(lower.includes(key),
      `criterion 2: body never names \`${key}\` (link takes node_a and node_b)`)
  }
  assert.match(lower, /link[^\n]{0,120}node_a[^\n]{0,120}node_b|node_a[^\n]{0,120}node_b[^\n]{0,120}link/,
    "criterion 2: body does not tie node_a/node_b to the link tool")

  assert.match(lower, /supersede[^\n]{0,160}new_text|new_text[^\n]{0,160}supersede/,
    "criterion 2: body does not document that supersede takes node_id and new_text")
})

// --- Criterion 3: absent-tool fallback for watches ---------------------------
test("criterion 3: body documents the watch_add/watch_resolve absent-tool fallback", async () => {
  // Falsifier: fallback removed, or the substitute path is wrong (watch created
  // with a node_type other than "watch", or resolved without edit + expires +
  // an append note).
  const { body } = await skill()
  // The skill wraps sentences, so a `[^\n]` span cannot bridge a line break.
  // Collapse whitespace before the bounded-span matches; the span limits stay
  // in place so each assertion remains falsifiable.
  const lower = body.toLowerCase().replace(/\s+/g, " ")

  for (const tool of ["watch_add", "watch_resolve"]) {
    assert.ok(lower.includes(tool),
      `criterion 3: body never names \`${tool}\` as a tool that may be absent`)
  }
  assert.match(lower, /(not|may not|might not|absent|missing|unavailable)[^\n]{0,120}catalog|catalog[^\n]{0,120}(not|may not|might not|absent|missing|unavailable)/,
    "criterion 3: body must say the watch tools may not be in a session's kindex catalog")

  assert.match(lower, /\badd\b[^\n]{0,200}node_type[^\n]{0,40}watch|node_type[^\n]{0,40}watch[^\n]{0,200}\badd\b/,
    'criterion 3: body must document creating a watch with add using node_type "watch"')
  assert.match(lower, /\bedit\b[^\n]{0,200}expires|expires[^\n]{0,200}\bedit\b/,
    "criterion 3: body must document resolving a watch with edit setting `expires`")
  assert.match(lower, /(resolve|closing|closed)[^\n]{0,200}\bappend\b|\bappend\b[^\n]{0,200}(resolve|note)/,
    "criterion 3: body must document an `append` note when resolving a watch")
})

// --- Criterion 4: near-miss search hits are not coverage ---------------------
test("criterion 4: body states a near-miss search hit is not coverage", async () => {
  // Falsifier: the guidance is dropped, or softened into "usually skip" wording
  // that no longer forbids skipping the capture.
  const { body } = await skill()
  // Same line-wrap problem as criterion 3: collapse whitespace so the
  // `[^\n]` spans can bridge wrapped lines; span limits keep it falsifiable.
  const lower = body.toLowerCase().replace(/\s+/g, " ")

  assert.match(lower, /near[ -]miss/,
    "criterion 4: body never uses the near-miss framing")
  assert.match(lower, /not coverage|isn.?t coverage|does not (count as|prove) coverage/,
    "criterion 4: body must state a near-miss search hit is not coverage")
  assert.match(lower, /fuzzy|adjacent/,
    "criterion 4: body must name a fuzzy match on an adjacent tool or topic")
  assert.match(lower, /(do not|does not|don.?t|doesn.?t|never|no)[^\n]{0,120}(skip|excuse)[^\n]{0,120}captur|captur[^\n]{0,120}(do not|does not|don.?t|doesn.?t|never|no)[^\n]{0,120}skip/,
    "criterion 4: body must say a near-miss does not excuse skipping the capture")
  assert.match(lower, /paid for/,
    "criterion 4: body must refer to the fact just paid for")
})

// --- Criterion 8 (this half): no existing test file is modified --------------
test("criterion 8: no existing test file is modified", async () => {
  // Falsifier: an edit or deletion under tests/ other than the two new files
  // named in the brief. Compares tracked contents against HEAD via
  // `git diff --quiet HEAD -- <paths>`, so an unrelated dirty file elsewhere
  // (e.g. opencode.json) cannot turn this red.
  // tests/signet-rules.test.js is the current phase's contract test; the pin
  // guards only its own phase's pre-existing tests.
  const NEW = ["tests/kindex-usage-skill.test.js", "tests/agent-nix-permissions.test.js", "tests/signet-rules.test.js"]
  const { stdout } = await run("git", ["ls-files", "--", "tests"], { cwd: repo })
  const tracked = stdout.split("\n").filter((l) => l.length > 0)
  const existing = tracked.filter((p) => !NEW.includes(p))
  assert.ok(existing.length > 0, "no tracked files under tests/ — the repo layout changed")

  const { code } = await run("git", ["diff", "--quiet", "HEAD", "--", ...existing], { cwd: repo })
    .then(() => ({ code: 0 }))
    .catch((err) => ({ code: err.code }))
  assert.equal(code, 0,
    `criterion 8: an existing test file differs from HEAD (git diff --quiet HEAD -- tests is nonzero)`)
})
