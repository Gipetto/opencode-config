import assert from "node:assert/strict"
import { execFile } from "node:child_process"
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
// `signet/rules.yaml` is parsed as TEXT by the small reader below — the repo's
// tests deliberately avoid a YAML dependency (see tests/agent-nix-permissions.js
// and tests/helpers/parse-profiles.js, which uses yq, not a JS YAML package).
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

// --- Minimal YAML reader for the documented ruleset shape ---------------------
// The file is a bare list of block mappings:
//   - name: ...
//     tool_pattern: ...
//     conditions:
//       - contains_word(parameters, 'rm')
//     action: DENY
//     ensure:
//       check: ...
// Values are scalars or lists of scalars; one nested mapping (`ensure`) is kept
// as a real object. Quoted scalars are unquoted; a `conditions` item keeps its
// inner text verbatim so predicate arguments survive.
//
// Indentation is the only structure this reader tracks, and it is tracked with
// an explicit stack rather than a single "current list key" variable: a rule
// nests at exactly two depths (rule fields at the item's own indent, `ensure`
// fields deeper), so a sibling key after a block must pop the block. The reader
// is pinned by the "parser self-test" cases below, which feed it an inline
// well-formed ruleset; those must stay green regardless of whether
// signet/rules.yaml exists, so a valid draft can never fail on parsing.
function unquote(value) {
  const m = value.match(/^(['"])([\s\S]*)\1$/)
  if (!m) return value
  // A double-quoted YAML scalar resolves backslash escapes; a single-quoted one
  // is literal. `ensure.check` routinely carries an embedded quote
  // ("test -d \"$TMPDIR/opencode\""), and a draft that writes it that way is
  // valid, so the escapes must not survive into the asserted value.
  return m[1] === '"' ? m[2].replace(/\\"/g, '"').replace(/\\\\/g, "\\") : m[2]
}

// Splits "key: value" on the first colon that is not inside quotes. A condition
// predicate legitimately carries colons inside its quoted argument
// (`param_contains(parameters, 'key: value')`), so a naive first-colon split
// would read the key as `param_contains(parameters, 'key` and lose the item.
function splitPair(line) {
  let quote = null
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === ":") {
      const after = line[i + 1]
      if (after !== undefined && after !== " " && after !== "\t") continue
      return [line.slice(0, i).trim(), line.slice(i + 1).trim()]
    }
  }
  return null
}

const BLOCK_INDICATORS = ["|", "|-", "|+", ">", ">-", ">+"]

function parseRules(text, path = RULES) {
  const lines = text.split(/\r?\n/)
  const body = []
  for (const line of lines) {
    // Header comments are checked separately as text; strip comments and blanks.
    if (/^\s*#/.test(line) || !/\S/.test(line)) continue
    body.push(line.replace(/\s+$/, ""))
  }
  assert.ok(body.length > 0, `${path} has no YAML content`)
  // Criterion 1: a bare list, not a mapping with a version/default_action wrapper.
  const topKey = body.findIndex((l) => /^[A-Za-z_][A-Za-z0-9_]*:/.test(l))
  assert.equal(topKey, -1,
    `criterion 1: ${path} must be a bare YAML list, but it has a top-level mapping key at line ${topKey + 1}: ${body[topKey]}`)
  for (const key of ["version", "default_action"]) {
    assert.ok(!new RegExp(`^\\s*${key}\\s*:`, "m").test(text),
      `criterion 1: ${path} must not carry a \`${key}:\` wrapper key`)
  }
  assert.match(body[0], /^-/,
    `criterion 1: ${path} must open with a list item ("- name: ..." or a bare "-"), found: ${body[0]}`)

  const rules = []
  let rule = null
  // Stack of currently open block collections, innermost last. `indent` is the
  // column a member of that collection starts at; `kind` is "list" or "map".
  const stack = []
  let folded = null

  const popTo = (indent) => {
    // A collection stays open only while its members start at or past its own
    // member indent. A key at a shallower column is a sibling of the key that
    // opened the block, so the block closes: `reason:` at the rule-field column
    // must land on the rule, not inside the `ensure:` mapping above it.
    while (stack.length > 0 && indent < stack[stack.length - 1].indent) stack.pop()
  }

  for (const line of body) {
    const indent = line.length - line.replace(/^\s+/, "").length
    const content = line.trim()

    // Continuation of a folded/literal scalar: every line deeper than the scalar
    // key's own indent belongs to it. Joined with spaces and collapsed, which is
    // what a folded block means for the prose fields (`reason`, `alternative`).
    if (folded && indent > folded.indent) {
      folded.parts.push(content)
      continue
    }
    if (folded) {
      folded.owner[folded.key] = folded.parts.join(" ").trim()
      folded = null
    }

    // A new list item at column 0 opens a rule; a deeper "-" is a member of the
    // innermost open list (a `conditions` entry).
    if (indent === 0 && /^-(\s|$)/.test(content)) {
      const rest = content.replace(/^-\s*/, "")
      rule = { __order: rules.length }
      rules.push(rule)
      stack.length = 0
      if (!rest) continue
      const pair = splitPair(rest)
      assert.ok(pair, `${path}: rule item is not a key/value pair: ${line}`)
      const [key, value] = pair
      if (value === "") {
        rule[key] = []
        stack.push({ kind: "list", indent: indent + 1, obj: rule[key], key })
      } else if (BLOCK_INDICATORS.includes(value)) {
        folded = { indent, owner: rule, key, parts: [] }
      } else {
        rule[key] = unquote(value)
      }
      continue
    }

    assert.ok(rule, `${path}: line before the first rule item: ${line}`)
    popTo(indent)
    const top = stack[stack.length - 1]

    if (/^-(\s|$)/.test(content)) {
      const member = content.replace(/^-\s*/, "")
      assert.ok(top && top.kind === "list",
        `${path}: list item with no owning key: ${line}`)
      assert.ok(Array.isArray(top.obj),
        `${path}: list item under \`${top.key}\` which is not a list: ${line}`)
      top.obj.push(unquote(member))
      continue
    }

    const pair = splitPair(content)
    assert.ok(pair, `${path}: unparseable line: ${line}`)
    const [key, value] = pair
    if (value === "") {
      // Opens a block collection. `ensure` is a mapping; every other empty-valued
      // key in this shape is a list.
      if (key === "ensure") {
        rule.ensure = {}
        stack.push({ kind: "map", indent: indent + 1, obj: rule.ensure, key })
      } else {
        rule[key] = []
        stack.push({ kind: "list", indent: indent + 1, obj: rule[key], key })
      }
      continue
    }
    if (BLOCK_INDICATORS.includes(value)) {
      const owner = top && top.kind === "map" ? top.obj : rule
      folded = { indent, owner, key, parts: [] }
      continue
    }
    // A scalar at the nested-map's depth belongs to that map (`ensure.check`),
    // not to the rule.
    if (top && top.kind === "map") top.obj[key] = unquote(value)
    else rule[key] = unquote(value)
  }
  if (folded) folded.owner[folded.key] = folded.parts.join(" ").trim()
  assert.ok(rules.length > 0, `${path} parsed to zero rules`)
  return rules
}

async function rulesText() {
  assert.ok(existsSync(join(repo, RULES)),
    `criterion 1: ${RULES} does not exist — the draft ruleset has not been written`)
  return readFile(join(repo, RULES), "utf8")
}

async function parsedRules() {
  return parseRules(await rulesText())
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

// --- Parser self-tests --------------------------------------------------------
// These pin the reader itself against an inline, well-formed ruleset that
// exercises every shape a real draft uses. They must stay green whether or not
// signet/rules.yaml exists: without them, a syntactically valid draft could
// fail the criterion tests on a reader bug rather than on its own content, and
// a red that cannot be traced to the draft is a false red.
//
// Falsifier for all of them: a regression in parseRules/splitPair — e.g. a
// sibling key after a block not popping the block (conditions swallowed), a
// folded `reason:` continuation treated as an unparseable line, or a key/value
// split on a colon inside a quoted predicate argument.
const SAMPLE_RULES = `# signet draft ruleset — documentation only.
# Installing is a manual copy, then signet-eval sign and signet-eval validate.
- name: block-recursive-delete
  tool_pattern: "Bash|bash|shell"
  conditions:
    - "any_of(parameters, ['rm -r', 'rm -rf', 'rm -fr'])"
    - "not(param_contains(file_path, '$TMPDIR'))"
    - "not(param_contains(filePath, '/var/folders'))"
  action: DENY
  reason: >-
    Recursive deletion is irreversible and the agent has no undo,
    so it is blocked outside the per-user temp area.
  alternative: Ask the user to run the deletion themselves.

- name: block-push-protected-ref
  tool_pattern: "Bash|bash"
  conditions:
    - "param_contains(parameters, 'git push')"
    - "param_contains(parameters, 'git pbs')"
    - "any_of(parameters, ['main', 'master', 'dev', 'staging', 'HEAD', 'refs/heads/', '--force'])"
  action: DENY
  reason: Pushing a protected ref rewrites shared history.

- name: ask-agent-permission-edit
  tool_pattern: "Edit|edit|write"
  conditions:
    - "param_eq(file_path, 'opencode.json')"
    - "param_eq(filePath, 'opencode.json')"
    - "param_contains(parameters, 'key: value with a colon')"
    - "any_of(parameters, ['agents/*.md', 'agents/*.md|opencode.json'])"
  action: ASK
  reason: |
    Editing an agent permission file changes what every later session may do.
    Ask first.
  alternative: Edit a copy and let the user apply it.

- name: ensure-temp-scratch-dir
  tool_pattern: "Bash|bash"
  conditions:
    - "param_contains(parameters, '$TMPDIR/opencode')"
  action: ENSURE
  reason: Scratch files must land in the per-user temp area.
  ensure:
    check: "test -d \\"$TMPDIR/opencode\\""
    timeout: 5
    message: "Create the per-user scratch directory before writing."
`

test("parser self-test: a well-formed multi-rule ruleset parses to the expected shape", () => {
  const rules = parseRules(SAMPLE_RULES, "inline sample")
  assert.equal(rules.length, 4, "parser: expected 4 rules in the sample")
  assert.deepEqual(rules.map((r) => r.name), [
    "block-recursive-delete",
    "block-push-protected-ref",
    "ask-agent-permission-edit",
    "ensure-temp-scratch-dir",
  ])
  // Each rule's `conditions` block is a list of exactly the predicates written.
  assert.deepEqual(rules.map((r) => (Array.isArray(r.conditions) ? r.conditions.length : null)),
    [3, 3, 4, 1], "parser: per-rule condition counts")
  // A sibling key after a block (`action:` after `conditions:`) must not swallow
  // the block's items or lose the key.
  assert.deepEqual(rules.map((r) => r.action), ["DENY", "DENY", "ASK", "ENSURE"])
  for (const rule of rules) {
    assert.ok(rule.tool_pattern && rule.reason,
      `parser: rule "${rule.name}" lost tool_pattern or reason`)
  }
})

test("parser self-test: folded and literal block scalars collapse into one string", () => {
  const rules = parseRules(SAMPLE_RULES, "inline sample")
  const folded = rules[0].reason
  assert.ok(!Array.isArray(folded), "parser: a folded `reason:` must be a string")
  assert.match(folded, /Recursive deletion is irreversible/, "parser: folded reason lost its first line")
  assert.match(folded, /per-user temp area\.$/, "parser: folded reason lost its continuation line")
  assert.ok(!folded.includes("\n"), "parser: a folded block must collapse to one line")
  assert.equal(rules[0].alternative, "Ask the user to run the deletion themselves.")
  const literal = rules[2].reason
  assert.match(literal, /agent permission file/, "parser: literal block reason lost its body")
  assert.ok(!Array.isArray(literal), "parser: a literal `reason: |` must be a string")
})

test("parser self-test: conditions keep embedded colons, quotes and pipes verbatim", () => {
  const rules = parseRules(SAMPLE_RULES, "inline sample")
  const deletion = rules[0].conditions
  assert.ok(deletion.some((c) => c.includes("rm -rf") && c.includes("rm -fr")),
    `parser: any_of list with quoted arguments was mangled: ${JSON.stringify(deletion)}`)
  assert.ok(deletion.some((c) => c.includes("not(") && c.includes("$TMPDIR")),
    "parser: a negated predicate with an embedded $TMPDIR argument was mangled")
  const pathed = rules[2].conditions
  assert.ok(pathed.some((c) => c.includes("key: value with a colon")),
    `parser: a colon inside a quoted predicate argument split the item: ${JSON.stringify(pathed)}`)
  assert.ok(pathed.some((c) => c.includes("agents/*.md|opencode.json")),
    "parser: a pipe inside a quoted predicate argument was mangled")
})

test("parser self-test: an ensure block keeps check, timeout and message off the rule", () => {
  const rules = parseRules(SAMPLE_RULES, "inline sample")
  const ensure = rules[3].ensure
  assert.ok(ensure && typeof ensure === "object" && !Array.isArray(ensure),
    "parser: `ensure:` must parse to a mapping")
  assert.equal(ensure.check, 'test -d "$TMPDIR/opencode"')
  assert.equal(ensure.timeout, "5")
  assert.equal(ensure.message, "Create the per-user scratch directory before writing.")
  // The nested keys must not leak onto the rule, which would let a stray
  // top-level `check:` pass as an ensure field.
  for (const key of ["check", "timeout", "message"])
    assert.ok(!(key in rules[3]), `parser: ensure field \`${key}\` leaked onto the rule`)
  // A sibling key after the ensure block (`reason:`) still lands on the rule.
  assert.match(rules[3].reason, /per-user temp area/,
    "parser: a rule field after an ensure block was absorbed into the block")
})

test("parser self-test: a bare top-level list item opens a rule", () => {
  // Both spellings of a list item are legal YAML and a draft may use either.
  const rules = parseRules("-\n  name: bare-item\n  action: DENY\n- name: inline-item\n  action: ASK",
    "inline sample")
  assert.equal(rules.length, 2)
  assert.deepEqual(rules.map((r) => r.name), ["bare-item", "inline-item"])
  assert.deepEqual(rules.map((r) => r.action), ["DENY", "ASK"])
})

test("parser self-test: rejects a version/default_action wrapper", () => {
  // The reader's criterion-1 guards must stay live alongside the new shapes.
  assert.throws(() => parseRules("version: 1\n- name: a\n  action: DENY", "inline sample"),
    /bare YAML list/)
  assert.throws(() => parseRules("- name: a\n  action: DENY\ndefault_action: DENY", "inline sample"),
    /bare YAML list/)
})

// The criteria 3/4 counting rule and the criterion 2 path-spelling rule are
// pure predicates over parsed rules, so pin them here on inline rulesets.
// Without this they would only ever run against a draft that does not exist yet,
// and a counting rule that over-counts would look indistinguishable from the
// missing file.
//
// Falsifier: `positiveConditions` failing to strip a `not(...)` (a temp
// exemption counted as a second deletion rule), or `namesField` matching a field
// name that appears only inside a quoted predicate value.
const COUNTING_RULES = `
- name: block-recursive-delete
  tool_pattern: "Bash|bash"
  conditions:
    - "any_of(parameters, ['rm -r', 'rm -rf', 'rm -fr'])"
    - "not(param_contains(file_path, '$TMPDIR'))"
    - "not(param_contains(filePath, '$TMPDIR'))"
  action: DENY
  reason: Recursive deletion is irreversible.

- name: block-scratch-in-tmp
  tool_pattern: "Bash|bash"
  conditions:
    - "param_contains(parameters, '/tmp/')"
    - "not(param_contains(parameters, 'rm -rf'))"
  action: DENY
  reason: Scratch files must not go to /tmp.

- name: block-push-protected-ref
  tool_pattern: "Bash|bash"
  conditions:
    - "param_contains(parameters, 'git push')"
    - "param_contains(parameters, 'git pbs')"
  action: DENY
  reason: Pushing a protected ref rewrites shared history.

- name: block-secrets-read
  tool_pattern: "Bash|bash|Read|read"
  conditions:
    - "param_contains(parameters, 'secrets/')"
    - "not(param_contains(parameters, 'git push'))"
  action: DENY
  reason: Secrets must never be printed.
`

test("counting rule: a command named only inside not(...) is not a second rule", () => {
  const rules = parseRules(COUNTING_RULES, "inline counting sample")
  assert.equal(rules.length, 4)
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
  const isPathTesting = (rule) => {
    const conditions = Array.isArray(rule.conditions) ? rule.conditions : [rule.conditions ?? ""]
    return PATH_FIELDS.some((field) => conditions.some((c) => namesField(c, field)))
  }
  const missing = (rule) => {
    const conditions = Array.isArray(rule.conditions) ? rule.conditions : [rule.conditions ?? ""]
    return PATH_FIELDS.filter((field) => !conditions.some((c) => namesField(c, field)))
  }
  const rules = parseRules(SAMPLE_RULES, "inline sample")
  const byName = Object.fromEntries(rules.map((r) => [r.name, r]))
  // The deletion and agent-permission rules name the path field in both
  // spellings, so they are path-testing and clean.
  for (const name of ["block-recursive-delete", "ask-agent-permission-edit"]) {
    assert.ok(isPathTesting(byName[name]), `${name}: should be path-testing`)
    assert.deepEqual(missing(byName[name]), [], `${name}: should name both spellings`)
  }
  // A rule reaching the path only through the serialized blob is exempt.
  assert.ok(!isPathTesting(byName["ensure-temp-scratch-dir"]),
    "a rule using only the serialized-blob predicates must stay exempt")
  // A one-spelling rule is the offender this criterion exists to catch.
  const oneSided = parseRules(
    "- name: one-sided\n  conditions:\n    - \"param_eq(file_path, 'opencode.json')\"\n" +
    "  action: ASK\n  reason: r\n", "inline sample")
  assert.ok(isPathTesting(oneSided[0]))
  assert.deepEqual(missing(oneSided[0]), ["filePath"])
  // A field name that appears only inside a quoted value does not make a rule
  // path-testing — the predicate must name the field as its argument.
  const quoted = parseRules(
    "- name: quoted-only\n  conditions:\n    - \"param_contains(parameters, 'file_path')\"\n" +
    "  action: DENY\n  reason: r\n", "inline sample")
  assert.ok(!isPathTesting(quoted[0]),
    "a field name inside a quoted value must not count as a named-field predicate")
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
    const label = rule.name || `rule #${rule.__order + 1}`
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
  const offenders = []
  let shell = 0
  let file = 0
  for (const rule of await parsedRules()) {
    const pattern = rule.tool_pattern ?? ""
    const label = rule.name ?? `rule #${rule.__order + 1}`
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
  for (const rule of await parsedRules()) {
    const conditions = Array.isArray(rule.conditions) ? rule.conditions : [rule.conditions ?? ""]
    const tested = PATH_FIELDS.filter((field) => conditions.some((c) => namesField(c, field)))
    if (tested.length === 0) continue
    pathTesting += 1
    const missing = PATH_FIELDS.filter((field) => !tested.includes(field))
    if (missing.length > 0) {
      offenders.push(`${rule.name ?? `rule #${rule.__order + 1}`}: names ${tested.join(", ")} but not ${missing.join(", ")}`)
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
  for (const rule of await parsedRules()) {
    const conditions = conditionText(rule)
    if (!/contains_word\(\s*parameters\s*,\s*['"]rm['"]\s*\)/.test(conditions)) continue
    const negated = conditions.match(/not\s*\(([\s\S]*)\)/)
    const exemptsTemp = Boolean(negated) && TEMP_TOKENS.some((t) => negated[1].includes(t))
    if (!exemptsTemp) offenders.push(rule.name ?? `rule #${rule.__order + 1}`)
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
  // Falsifier: an added file (untracked or staged) that names ~/.signet or
  // $HOME/.signet together with a write, copy or signing verb — that would apply
  // the draft to the live HMAC-sealed policy, which this task must never do.
  // This test file itself quotes the path as a forbidden-token contract, so it
  // is excluded by name; every other added file is in scope.
  const SELF = "tests/signet-rules.test.js"
  const { stdout } = await run("git", ["status", "--porcelain"], { cwd: repo })
  const added = stdout.split("\n")
    .map((l) => l.replace(/^\s*\S+\s+/, "").trim())
    .filter((p) => p.length > 0 && p !== "ACCEPTANCE.md" && p !== SELF)
  const offenders = []
  for (const path of added) {
    const absolute = join(repo, path)
    if (!existsSync(absolute)) continue
    let text
    try {
      text = await readFile(absolute, "utf8")
    } catch {
      continue
    }
    const flat = text.replace(/\s+/g, " ").toLowerCase()
    if (!flat.includes(".signet")) continue
    if (/\b(cp|rsync|install|tee|write|copy|sign|re-sign|resign|mv)\b|>>|> ~|mkdir/.test(flat))
      offenders.push(path)
  }
  assert.deepEqual(offenders, [],
    `criterion 6: added files touch ~/.signet:\n${offenders.join("\n")}`)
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
