import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { promisify } from "node:util"

// Contract tests for the draft, version-controlled signet ruleset
// (ACCEPTANCE.md criteria 1-6, plus the "no existing test modified" half of
// criterion 8). Nothing here applies anything to the live policy: no test reads,
// writes or copies under ~/.signet, and no test runs `signet-eval`, `nix`,
// `make`, install.sh, or the network.
//
// `signet/rules.yaml` is parsed with `yq -j`, the repo's established YAML route
// (see tests/helpers/parse-profiles.js, used by nemo-model/single-h-model/
// single-gguf-model tests). This machine's yq is the jq-wrapper flavor
// (kislyuk-style): `-j` selects JSON output, so the parse is `yq -j . <file>`
// plus JSON.parse. The helper itself is profiles-shaped (it flattens
// `.profiles` into an agent map), so only its invocation is reusable here.
// Every expected value is a literal contract string transcribed from the
// criteria, never read back out of the draft.
//
// Red-missing while signet/rules.yaml is absent (criteria 1-6): that is the
// expected state until the draft is written.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..")
const run = promisify(execFile)
const RULES = "signet/rules.yaml"

// --- Contract constants (transcribed from the criteria) ----------------------
const ACTIONS = ["DENY", "ASK", "ENSURE"]
const REQUIRED_KEYS = ["name", "tool_pattern", "conditions", "action", "reason"]
// The two host vocabularies: the user's live rules match the capitalized
// exec_command family, OpenCode's tool names are lowercase.
const SHELL_TOKENS = ["Bash", "bash"]
const FILE_TOKENS = ["Edit", "edit"]
// A rule is shell-level when its pattern names a shell tool in either
// vocabulary; file-write-level when it names a file-write tool. A pattern that
// names neither (e.g. a catch-all) is exempt from criterion 2's both-vocabulary
// requirement, which the criteria scope to those two classes.
const SHELL_HINT = /\b(?:bash|exec_command|shell|terminal|shell_command)\b/i
const FILE_HINT = /\b(?:edit|write|patch|apply_patch|multiedit|str_replace_editor)\b/i
// The per-user temp area the deletion rule must exempt (AGENTS.md names both
// spellings: the $TMPDIR variable and the /var/folders/**/T/ layout).
const TEMP_TOKENS = ["$TMPDIR", "TMPDIR", "/var/folders"]
const PUSH_TOKENS = ["main", "master", "dev", "staging", "HEAD", "refs/heads/", "--force"]
// Criterion 5's six invariants: each entry is the literal contract evidence the
// draft's encoding of that invariant must carry.
const INVARIANTS = [
  {
    id: "acceptance-artifact",
    tokens: ["ACCEPTANCE.md"],
    note: "committing the working artifact ACCEPTANCE.md",
  },
  {
    id: "scratch-tmp",
    tokens: ["/tmp", "TMPDIR"],
    note: "writing scratch files to /tmp instead of the per-user temp area",
  },
  {
    id: "system-rebuild",
    tokens: ["nixos-rebuild", "home-manager", "sudo"],
    note: "applying a system rebuild",
  },
  {
    id: "flake-update",
    tokens: ["nix flake update"],
    note: "updating flake inputs",
  },
  {
    id: "secrets-read",
    tokens: ["secrets/"],
    note: "reading or printing files under secrets/",
  },
  {
    id: "agent-permission-edit",
    tokens: ["agents/", "opencode.json"],
    action: "ASK",
    note: "editing an agent permission file with action ASK",
  },
]
// Criterion 6: files the draft change must leave untouched, and the lifecycle
// statements its header comment must carry.
const UNTOUCHED = ["install.sh", "uninstall.sh", "bin", "agents"]
const LIFECYCLE = ["signet-eval sign", "signet-eval validate", "signet-eval test"]
// Criterion 7's keep set, and the pre-existing dirty hunk that is allowed to
// remain in opencode.json.
const KEEP = ["profiles.yaml", "flake.nix", "Makefile", "README.md"]
const PREEXISTING = "primeTimeoutMs"
const PREEXISTING_CONTEXT = "abandonAfterChunks"

// --- YAML route: `yq -j`, same as tests/helpers/parse-profiles.js ------------
// The ruleset is a bare list of block mappings:
//   - name: ...
//     tool_pattern: ...
//     conditions:
//       - contains_word(parameters, 'rm')
//     action: DENY
//     ensure:
//       check: ...
// `yq -j .` renders it as JSON, so parsing is one exec plus JSON.parse: quoted
// scalars are unquoted, folded and literal block scalars collapse the way YAML
// says, a `conditions` item keeps its predicate text verbatim (colons, pipes and
// quotes inside quoted arguments included), and `ensure` is a real mapping whose
// keys cannot leak onto the rule. None of that needed a hand-written reader.
async function rulesText() {
  assert.ok(existsSync(join(repo, RULES)),
    `criterion 1: ${RULES} does not exist — the draft ruleset has not been written`)
  return readFile(join(repo, RULES), "utf8")
}

async function parsedRules() {
  await rulesText()
  // These shape guards stay guarded here rather than by a one-off sample: the
  // criterion tests read positionally (`rule.name`, `Array.isArray(
  // rule.conditions)`), so a yq that returned a wrapper mapping or stringified
  // the condition list would turn every criterion red for the wrong reason.
  const rules = JSON.parse(execFileSync("yq", ["-j", ".", join(repo, RULES)], { encoding: "utf8" }))
  assert.ok(Array.isArray(rules) && rules.length > 0,
    `criterion 1: ${RULES} must parse to a non-empty list, got ${typeof rules}`)
  assert.ok(typeof rules[0] === "object" && !Array.isArray(rules[0]),
    `criterion 1: ${RULES} must parse to a list of mappings`)
  assert.ok(Array.isArray(rules[0].conditions),
    `criterion 1: ${RULES} parsed, but its first rule's \`conditions\` is not a list`)
  return rules
}

// Flattens a rule's condition predicates into one searchable string, including
// any nested `ensure` block, so a criterion can be falsified by a condition that
// is missing the token entirely.
function conditionText(rule) {
  const conditions = Array.isArray(rule.conditions) ? rule.conditions : [rule.conditions ?? ""]
  const ensure = rule.ensure && typeof rule.ensure === "object"
    ? Object.entries(rule.ensure).map(([k, v]) => `${k}: ${v}`)
    : []
  return [...conditions, ...ensure].join("\n")
}

const hasToken = (haystack, token) => haystack.includes(token)

// A rule tests a file path when any of its conditions names one of the two host
// spellings of the path parameter.
const PATH_FIELDS = ["file_path", "filePath"]
// Predicates that read a *named* parameter key, so the key must match the host's
// spelling exactly: `param_eq(file_path, ...)` never fires on OpenCode, whose
// parameter is `filePath`. The remaining predicates (`contains`, `contains_word`,
// `any_of`) read the serialized parameter blob, which carries both spellings, so
// a rule using only those is exempt from the both-spellings requirement.
const NAMED_FIELD_PREDICATES = ["matches", "param_eq", "param_contains"]

// True when a condition predicate names `field` as its argument rather than
// merely mentioning it inside a quoted value: `param_eq(file_path, 'x')` yes,
// `param_contains(parameters, 'file_path')` no.
const namesField = (condition, field) =>
  NAMED_FIELD_PREDICATES.some((pred) =>
    new RegExp(`\\b${pred}\\s*\\(\\s*${field}\\s*,`).test(condition))

// --- Pure-helper self-tests ---------------------------------------------------
// The criteria 3/4 counting rule and the criterion 2 path-spelling rule are
// pure predicates over condition strings, so pin them here on literal arrays:
// no file, no parse. Without these, a counting rule that over-counts would be
// indistinguishable from a broken draft.
//
// Falsifier: `positiveConditions` failing to strip a `not(...)` (a temp
// exemption counted as a second deletion rule), or `namesField` matching a
// field name that appears only inside a quoted predicate value.
test("counting rule: a command named only inside not(...) is not a second rule", () => {
  // Literal condition arrays — no file, no parse.
  const rules = [
    { name: "block-recursive-delete", conditions: [
      "any_of(parameters, ['rm -r', 'rm -rf', 'rm -fr'])",
      "not(param_contains(file_path, '$TMPDIR'))",
      "not(param_contains(filePath, '$TMPDIR'))",
    ] },
    { name: "block-scratch-in-tmp", conditions: [
      "param_contains(parameters, '/tmp/')",
      "not(param_contains(parameters, 'rm -rf'))",
    ] },
    { name: "block-push-protected-ref", conditions: [
      "param_contains(parameters, 'git push')",
      "param_contains(parameters, 'git pbs')",
    ] },
    { name: "block-secrets-read", conditions: [
      "param_contains(parameters, 'secrets/')",
      "not(param_contains(parameters, 'git push'))",
    ] },
  ]
  const deletions = rules.filter((r) => /\brm\b/.test(positiveConditions(r)))
  assert.deepEqual(deletions.map((r) => r.name), ["block-recursive-delete"],
    "a rule that names rm only in its not(...) carve-out must not count as a deletion rule")
  const pushes = rules.filter((r) => /\bgit p(?:ush|bs)\b/.test(positiveConditions(r)))
  assert.deepEqual(pushes.map((r) => r.name), ["block-push-protected-ref"],
    "a rule that names git push only in its not(...) carve-out must not count as a push rule")
  // The positive text of the exempting rules must not carry the command at all,
  // which is what makes the count robust rather than merely filtered.
  assert.ok(!/\brm\b/.test(positiveConditions(rules[1])))
  assert.ok(!/git p(?:ush|bs)/.test(positiveConditions(rules[3])))
})

test("criterion 2 path spelling: named-field predicates need both spellings", () => {
  // Literal condition strings — no file, no parse. `namesField` must match a
  // field named as the predicate's argument, and never a field name that
  // appears only inside a quoted predicate value.
  assert.ok(namesField("param_eq(file_path, 'opencode.json')", "file_path"))
  assert.ok(namesField("param_eq( filePath , 'opencode.json')", "filePath"))
  assert.ok(namesField("matches(file_path, '^agents/')", "file_path"))
  assert.ok(namesField("param_contains(filePath, 'opencode.json')", "filePath"))
  assert.ok(!namesField("param_contains(parameters, 'file_path')", "file_path"),
    "a field name inside a quoted value must not count as a named-field predicate")
  assert.ok(!namesField("any_of(parameters, ['filePath'])", "filePath"))
  assert.ok(!namesField("param_eq(file_path, 'x')", "filePath"),
    "one spelling must not satisfy the other")
  // The both-spellings requirement this predicate serves: a rule naming only
  // file_path is missing filePath — the offender criterion 2 exists to catch.
  const oneSided = ["param_eq(file_path, 'opencode.json')"]
  const missing = PATH_FIELDS.filter((field) => !oneSided.some((c) => namesField(c, field)))
  assert.deepEqual(missing, ["filePath"])
})

// --- Criterion 1: bare list, >= 15 rules, required fields, valid actions ------
test("criterion 1: signet/rules.yaml is a bare list of >= 15 complete rules", async () => {
  // Falsifier: file absent (red-missing); a `version:`/`default_action:` wrapper
  // mapping instead of a bare list; fewer than 15 rules; a rule missing or
  // empty on name/tool_pattern/conditions/action/reason; an action outside
  // DENY/ASK/ENSURE.
  const rules = await parsedRules()
  assert.ok(rules.length >= 15,
    `criterion 1: expected at least 15 rules, parsed ${rules.length}`)
  for (const rule of rules) {
    const label = rule.name || `rule #${rules.indexOf(rule) + 1}`
    for (const key of REQUIRED_KEYS) {
      const value = key === "conditions"
        ? (Array.isArray(rule[key]) ? rule[key].filter((c) => c && c.trim()).length : 0)
        : (rule[key] ?? "").trim().length
      assert.ok(value > 0, `criterion 1: rule "${label}" has no non-empty \`${key}\``)
    }
    assert.ok(ACTIONS.includes((rule.action ?? "").trim()),
      `criterion 1: rule "${label}" has action "${rule.action}", must be one of ${ACTIONS.join(", ")}`)
  }
})

// --- Criterion 2: both host vocabularies in every class of pattern -----------
test("criterion 2: shell rules match Bash and bash; file-write rules match Edit and edit", async () => {
  // Falsifier: a shell-level rule whose pattern lists only the capitalized
  // exec_command vocabulary (so OpenCode's lowercase `bash` is unpoliced), or a
  // file-write-level rule listing only one casing of Edit.
  const rules = await parsedRules()
  const offenders = []
  let shell = 0
  let file = 0
  for (const rule of rules) {
    const pattern = rule.tool_pattern ?? ""
    const label = rule.name ?? `rule #${rules.indexOf(rule) + 1}`
    if (SHELL_HINT.test(pattern)) {
      shell += 1
      for (const token of SHELL_TOKENS) {
        if (!hasToken(pattern, token)) offenders.push(`${label}: shell rule pattern lacks "${token}"`)
      }
    }
    if (FILE_HINT.test(pattern)) {
      file += 1
      for (const token of FILE_TOKENS) {
        if (!hasToken(pattern, token)) offenders.push(`${label}: file-write rule pattern lacks "${token}"`)
      }
    }
  }
  assert.ok(shell > 0, "criterion 2: no shell-level rule found — the ruleset polices no shell tool")
  assert.ok(file > 0, "criterion 2: no file-write-level rule found — the ruleset polices no file-write tool")
  assert.deepEqual(offenders, [],
    `criterion 2: patterns must carry both host vocabularies:\n${offenders.join("\n")}`)
})

test("criterion 2: a rule that tests a file path tests both file_path and filePath", async () => {
  // Falsifier: a rule whose conditions name only one host spelling of the path
  // parameter — e.g. `param_eq(file_path, 'opencode.json')` with no `filePath`
  // twin. That rule silently never fires on the other host, so the invariant it
  // encodes is unenforced there while the ruleset still looks complete.
  // Rules that reach the path only through the serialized-blob predicates
  // (`contains`, `contains_word`, `any_of` on `parameters`) are exempt: the blob
  // carries both spellings, so they already cover both hosts.
  const offenders = []
  let pathTesting = 0
  const rules = await parsedRules()
  for (const rule of rules) {
    const conditions = Array.isArray(rule.conditions) ? rule.conditions : [rule.conditions ?? ""]
    const tested = PATH_FIELDS.filter((field) => conditions.some((c) => namesField(c, field)))
    if (tested.length === 0) continue
    pathTesting += 1
    const missing = PATH_FIELDS.filter((field) => !tested.includes(field))
    if (missing.length > 0) {
      offenders.push(`${rule.name ?? `rule #${rules.indexOf(rule) + 1}`}: names ${tested.join(", ")} but not ${missing.join(", ")}`)
    }
  }
  assert.ok(pathTesting > 0,
    "criterion 2: no rule tests a file-path field — the ruleset polices no path")
  assert.deepEqual(offenders, [],
    `criterion 2: path-testing rules must name both host spellings:\n${offenders.join("\n")}`)
})

// --- Criteria 3/4 counting rule ----------------------------------------------
// "Exactly one deletion rule" and "exactly one push rule" count only rules with
// a *positive* predicate for the command — one that actually fires on it. A rule
// that mentions `rm` or `git push` solely inside a `not(...)` exemption is an
// escape hatch on some other rule, not a second deletion or push rule, so it
// must not be counted. Counting any textual mention made both criteria brittle:
// a valid draft that exempts the temp area on the scratch-file rule, or exempts
// `git push --tags` on an unrelated rule, would fail on the count alone.
//
// A predicate is positive when it survives stripping every balanced `not(...)`.
function positiveConditions(rule) {
  const conditions = Array.isArray(rule.conditions) ? rule.conditions : [rule.conditions ?? ""]
  return conditions.filter((c) => {
    let text = c
    let prev
    do {
      prev = text
      text = text.replace(/\bnot\s*\([^()]*\)/g, " ")
    } while (text !== prev)
    return /\bnot\s*\(/.test(text) === false
  }).join("\n")
}

// --- Criterion 3: exactly one deletion rule, temp-exempt, no bare rm deny -----
test("criterion 3: exactly one deletion rule denies recursive rm and exempts the temp area", async () => {
  // Falsifier: zero or two rules with a positive `rm` predicate; a deletion rule
  // that omits one of rm -r / rm -rf / rm -fr; the negated temp exemption dropped
  // (so scratch cleanup under $TMPDIR is denied); the rule's action not DENY.
  // Counting rule: positive `rm` predicates only (see above), so a rule that
  // names `rm` only inside its `not(...)` temp exemption is not a second
  // deletion rule.
  const rules = await parsedRules()
  const deletions = rules.filter((r) => /\brm\b/.test(positiveConditions(r)))
  assert.equal(deletions.length, 1,
    `criterion 3: expected exactly one rule with a positive rm predicate, found ${deletions.length}: ` +
    deletions.map((r) => r.name).join(", "))
  const rule = deletions[0]
  const conditions = conditionText(rule)
  assert.equal((rule.action ?? "").trim(), "DENY",
    `criterion 3: deletion rule "${rule.name}" must have action DENY, found "${rule.action}"`)
  for (const form of ["rm -r", "rm -rf", "rm -fr"]) {
    assert.ok(hasToken(conditions, form),
      `criterion 3: deletion rule "${rule.name}" does not cover \`${form}\``)
  }
  assert.match(conditions, /\bnot\s*\(/,
    `criterion 3: deletion rule "${rule.name}" conditions must include a negated predicate`)
  assert.ok(TEMP_TOKENS.some((t) => hasToken(conditions, t)),
    `criterion 3: deletion rule "${rule.name}" has no per-user temp exemption (${TEMP_TOKENS.join(" / ")})`)
})

test("criterion 3: no rule denies rm outright with a bare contains_word and no temp exemption", async () => {
  // Falsifier: a rule whose conditions are just `contains_word(parameters, 'rm')`
  // (optionally with a not(...) that never names the temp area) — that denies all
  // deletion, including the sanctioned scratch cleanup.
  const offenders = []
  const rules = await parsedRules()
  for (const rule of rules) {
    const conditions = conditionText(rule)
    if (!/contains_word\(\s*parameters\s*,\s*['"]rm['"]\s*\)/.test(conditions)) continue
    const negated = conditions.match(/not\s*\(([\s\S]*)\)/)
    const exemptsTemp = Boolean(negated) && TEMP_TOKENS.some((t) => negated[1].includes(t))
    if (!exemptsTemp) offenders.push(rule.name ?? `rule #${rules.indexOf(rule) + 1}`)
  }
  assert.deepEqual(offenders, [],
    `criterion 3: rules deny rm with no temp exemption:\n${offenders.join("\n")}`)
})

// --- Criterion 4: exactly one push-protection rule ---------------------------
test("criterion 4: exactly one DENY push rule covers git push, git pbs, and every protected ref", async () => {
  // Falsifier: zero or multiple rules with a positive `git push`/`git pbs`
  // predicate; action ASK instead of DENY; the `git pbs` typo alias missing; any
  // of main/master/dev/staging/HEAD/refs/heads/--force absent from the
  // conditions. Counting rule: positive predicates only (see above), so a rule
  // that names `git push` only inside a `not(...)` carve-out is not a second
  // push-protection rule.
  const rules = await parsedRules()
  const pushes = rules.filter((r) => /\bgit p(?:ush|bs)\b/.test(positiveConditions(r)))
  assert.equal(pushes.length, 1,
    `criterion 4: expected exactly one rule with a positive git push predicate, found ${pushes.length}: ` +
    pushes.map((r) => r.name).join(", "))
  const rule = pushes[0]
  assert.equal((rule.action ?? "").trim(), "DENY",
    `criterion 4: push rule "${rule.name}" must have action DENY, found "${rule.action}"`)
  const conditions = conditionText(rule)
  for (const command of ["git push", "git pbs"]) {
    assert.ok(hasToken(conditions, command),
      `criterion 4: push rule "${rule.name}" conditions do not match \`${command}\``)
  }
  for (const token of PUSH_TOKENS) {
    assert.ok(hasToken(conditions, token),
      `criterion 4: push rule "${rule.name}" conditions do not cover \`${token}\``)
  }
})

// --- Criterion 5: the six frontmatter/prose invariants -----------------------
for (const invariant of INVARIANTS) {
  test(`criterion 5: a rule encodes the "${invariant.id}" invariant (${invariant.note})`, async () => {
    // Falsifier: no rule's conditions name the invariant's target; or the ASK
    // invariant encoded as DENY/ENSURE; or the target named only in a comment
    // or reason rather than a condition.
    const rules = await parsedRules()
    const matches = rules.filter((rule) => {
      const conditions = conditionText(rule)
      return invariant.tokens.every((token) => hasToken(conditions, token))
    })
    assert.ok(matches.length > 0,
      `criterion 5: no rule's conditions encode "${invariant.id}" — expected ${invariant.tokens.join(" + ")}`)
    if (invariant.action) {
      assert.ok(matches.some((r) => (r.action ?? "").trim() === invariant.action),
        `criterion 5: "${invariant.id}" must be encoded with action ${invariant.action}`)
    }
  })
}

// --- Criterion 6: documentation only + lifecycle header ----------------------
const COMMENT_PREFIXES = {
  ".yaml": "#", ".yml": "#", ".sh": "#", ".bash": "#", ".toml": "#",
  ".js": "//", ".ts": "//", ".mjs": "//",
}

// Strips comment lines for the file's type, then reports whether the remaining
// code performs applying the draft to the live policy: names ~/.signet (or
// $HOME/.signet) together with a write/copy/sign verb. A comment cannot write a
// file, so a documentation header naming the install steps is clean; only an
// executable statement is an offender. Exported-in-file so the discrimination
// cases below run in memory.
function appliesToLivePolicy(fileName, text) {
  const base = fileName.split("/").pop()
  const prefix = base === "Makefile" ? "#" : COMMENT_PREFIXES[base.slice(base.lastIndexOf("."))]
  const code = text.split(/\r?\n/)
    .filter((line) => !(prefix && line.trimStart().startsWith(prefix)))
    .join("\n")
    .replace(/\s+/g, " ")
    .toLowerCase()
  if (!/\.signet|\$home\/\.signet/.test(code)) return false
  return /\b(cp|rsync|install|tee|copy|sign|re-sign|resign|mv|ln|sponge)\b|\bsed -i\b|>\s*["']?[\w~/$.-]*\.signet|\.signet[\s\S]*\bwrite\w*|\bwrite\w*[\s\S]*\.signet|>>|mkdir/.test(code)
}

test("criterion 6: install.sh, uninstall.sh, bin/ and agents/*.md are unmodified", async () => {
  // Falsifier: any byte change to install.sh, uninstall.sh, anything under bin/,
  // or any agents/*.md, measured against the committed blobs so an unrelated
  // dirty file (opencode.json) cannot turn this red.
  const { stdout } = await run("git", ["ls-files", "--", ...UNTOUCHED], { cwd: repo })
  const tracked = stdout.split("\n").filter((l) => l.length > 0)
  assert.ok(tracked.length > 10, "criterion 6: expected many tracked files under install.sh/uninstall.sh/bin/agents")
  const { code } = await run("git", ["diff", "--quiet", "HEAD", "--", ...UNTOUCHED], { cwd: repo })
    .then(() => ({ code: 0 }))
    .catch((err) => ({ code: err.code }))
  assert.equal(code, 0,
    `criterion 6: a file the draft must not touch differs from HEAD (git diff --quiet HEAD -- ${UNTOUCHED.join(" ")})`)
})

test("criterion 6: no file added by this change writes to, copies into, or re-signs ~/.signet", async () => {
  // Falsifier: an added or modified file whose *code* (comment lines stripped)
  // names ~/.signet or $HOME/.signet together with a write, copy or signing
  // verb — that would apply the draft to the live HMAC-sealed policy, which
  // this task must never do. A comment header that merely documents the manual
  // install is clean; the sibling header test requires it.
  // This test file itself quotes the path as a forbidden-token contract, so it
  // is excluded by name; every other added or modified file is in scope.
  const SELF = "tests/signet-rules.test.js"
  // -uall expands untracked directories to their files; without it `?? signet/`
  // is a directory, readFile throws, and the scan is vacuous.
  const { stdout } = await run("git", ["status", "--porcelain", "-uall"], { cwd: repo })
  const changed = stdout.split("\n")
    .map((l) => l.replace(/^\s*\S+\s+/, "").trim())
    .filter((p) => p.length > 0 && p !== "ACCEPTANCE.md" && p !== SELF)
  const offenders = []
  let inspected = 0
  for (const path of changed) {
    const absolute = join(repo, path)
    if (!existsSync(absolute)) continue
    let text
    try {
      text = await readFile(absolute, "utf8")
    } catch {
      continue
    }
    inspected += 1
    if (appliesToLivePolicy(path, text)) offenders.push(path)
  }
  assert.ok(inspected > 0,
    "criterion 6: no added or modified file was inspected — the scan proves nothing")
  assert.deepEqual(offenders, [],
    `criterion 6: added files touch ~/.signet:\n${offenders.join("\n")}`)
})

test("criterion 6 discrimination: a documenting header is clean, an installing script is caught", () => {
  // Literal in-memory cases — no file, no git. Falsifier: stripping comments
  // per file type, or matching on raw text instead of stripped code.
  const doc = [
    "# Draft ruleset. Installing is a manual copy:",
    "#   cp signet/rules.yaml ~/.signet/rules.yaml && signet-eval sign",
    "rules:",
    "  - name: block-recursive-delete",
    "    action: DENY",
  ].join("\n")
  assert.ok(!appliesToLivePolicy("signet/rules.yaml", doc),
    "a YAML comment header naming ~/.signet, cp and signet-eval sign must not be an offender")
  const script = [
    "#!/bin/sh",
    "cp signet/rules.yaml ~/.signet/rules.yaml",
    "signet-eval sign",
  ].join("\n")
  assert.ok(appliesToLivePolicy("signet/install-draft.sh", script),
    "a script that copies the draft into ~/.signet and signs it must be caught")
  const redirect = [
    "#!/bin/sh",
    "cat signet/rules.yaml > ~/.signet/rules.yaml",
  ].join("\n")
  assert.ok(appliesToLivePolicy("signet/install-redirect.sh", redirect),
    "a script that redirects the draft into ~/.signet must be caught")
  const writer = [
    "const fs = require('fs')",
    'fs.writeFileSync(path.join(home, ".signet", "rules.yaml"), text)',
  ].join("\n")
  assert.ok(appliesToLivePolicy("scripts/install-draft.js", writer),
    "a script that writes the draft into ~/.signet via writeFileSync must be caught")
  const homeRedirect = [
    "#!/bin/sh",
    'cat signet/rules.yaml > "$HOME/.signet/rules.yaml"',
  ].join("\n")
  assert.ok(appliesToLivePolicy("signet/install-home.sh", homeRedirect),
    'a script that redirects the draft into "$HOME/.signet" must be caught')
  const sedInPlace = [
    "#!/bin/sh",
    "sed -i '' 's/x/y/' ~/.signet/rules.yaml",
  ].join("\n")
  assert.ok(appliesToLivePolicy("signet/tweak-live.sh", sedInPlace),
    "a script that edits ~/.signet/rules.yaml in place with sed -i must be caught")
})

test("criterion 6: the draft header documents manual copy, sign, validate, and test", async () => {
  // Falsifier: header comment absent or missing one of the four lifecycle facts
  // (manual copy, signet-eval sign, signet-eval validate, signet-eval test as a
  // dry run), leaving a reader to guess that the draft is not auto-installed.
  const text = await rulesText()
  const header = text.split(/\r?\n/).slice(0, 40).filter((l) => /^\s*#/.test(l)).join("\n")
  assert.ok(header.length > 0, `criterion 6: ${RULES} has no leading comment header`)
  const flat = header.replace(/\s+/g, " ").toLowerCase()
  assert.match(flat, /manual|copy|cp\b/,
    "criterion 6: header must state that installing is a manual copy")
  for (const step of LIFECYCLE) {
    assert.ok(flat.includes(step.toLowerCase()),
      `criterion 6: header must name \`${step}\``)
  }
  assert.match(flat, /signet-eval test[^\n]{0,120}(dry|dry-run|dry run|checks? a rule|simulat)|(dry[ -]run|dry run)[^\n]{0,120}signet-eval test/,
    "criterion 6: header must state that `signet-eval test` dry-runs a rule")
})

// --- Criterion 7: keep-properties --------------------------------------------
test("criterion 7: opencode.json gains no change beyond the pre-existing primeTimeoutMs hunk", async () => {
  // Falsifier: any added or removed line in opencode.json outside the dirty
  // hunk that was already there before this task — i.e. a new edit on top of it.
  // The hunk's added line carries primeTimeoutMs and its context line is the
  // line it was appended after, so both are allowed; only other lines are new.
  const { stdout } = await run("git", ["diff", "--unified=0", "--", "opencode.json"], { cwd: repo })
  const changed = stdout.split("\n").filter((l) => /^[+-][^+-]/.test(l))
  const newChanges = changed.filter((l) => !l.includes(PREEXISTING) && !l.includes(PREEXISTING_CONTEXT))
  assert.deepEqual(newChanges, [],
    `criterion 7: opencode.json has changes beyond the ${PREEXISTING} hunk:\n${newChanges.join("\n")}`)
})

test(`criterion 7: ${KEEP.join(", ")} are unmodified`, async () => {
  // Falsifier: any byte change to profiles.yaml, flake.nix, Makefile or
  // README.md, measured against the committed blobs.
  const { code } = await run("git", ["diff", "--quiet", "HEAD", "--", ...KEEP], { cwd: repo })
    .then(() => ({ code: 0 }))
    .catch((err) => ({ code: err.code }))
  assert.equal(code, 0,
    `criterion 7: a keep file differs from HEAD (git diff --quiet HEAD -- ${KEEP.join(" ")})`)
})

// --- Criterion 8 (this half): no existing test file is modified --------------
test("criterion 8: no existing test file is modified", async () => {
  // Falsifier: an edit or deletion of a tracked file under tests/ other than this
  // new file. Uses `git diff --quiet HEAD -- <paths>` against the committed
  // blobs, so an unrelated dirty file elsewhere cannot turn this red.
  const NEW = ["tests/signet-rules.test.js"]
  const { stdout } = await run("git", ["ls-files", "--", "tests"], { cwd: repo })
  const existing = stdout.split("\n").filter((l) => l.length > 0 && !NEW.includes(l))
  assert.ok(existing.length > 0, "no tracked files under tests/ — the repo layout changed")
  const { code } = await run("git", ["diff", "--quiet", "HEAD", "--", ...existing], { cwd: repo })
    .then(() => ({ code: 0 }))
    .catch((err) => ({ code: err.code }))
  assert.equal(code, 0,
    "criterion 8: an existing test file differs from HEAD (git diff --quiet HEAD -- tests is nonzero)")
})
