import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { readdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { promisify } from "node:util"
import { agentRules, findRule, subagentNames as helperSubagentNames, resolveBaseRef, BASE_REF_CANDIDATES } from "./helpers/permission-rules.js"

// Contract tests for the worker-agent shell allowlist widening (ACCEPTANCE.md
// criteria 1-6, 8, 9). Expected values are literal contract strings
// transcribed from the criteria, never read back out of agents/*.md or
// AGENTS.md. Agent files are parsed as TEXT with the shared frontmatter-rule
// helper; the only commands run here are `git diff --quiet` keep-property
// probes. No test runs a shell command, an agent, or the network.
//
// Red-behavior for criteria 1-5 and 8 while the eight worker agents carry no
// echo/printf/sed grants and AGENTS.md carries no workdir guidance.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..")
const run = promisify(execFile)

// --- Criteria 1/2/5: the eight workers in scope -------------------------------
const WORKERS = ["test", "implement", "verify", "review", "critic", "refute", "scout", "proportionality"]
const COMMON_ALLOW = ["echo *", "printf *", "sed -n *"]
// opencode matches a shell resource against the whole sub-command, `*` matches
// any characters, and the LAST matching rule wins. `sed -n * -i*` cannot cover
// `sed -n -i 's/a/b/' f`: the first `*` needs something to absorb before the
// literal ` -i`, and with `-i` immediately after `-n ` there is nothing. So the
// adjacent-flag forms need their own denies.
const INPLACE_DENY = ["sed -n -i*", "sed -n --in-place*", "sed -n * -i*", "sed -n * --in-place*"]

// --- Criterion 2: every `yq *` grant needs its in-place denies -----------------
const YQ_ALLOW = "yq *"
const YQ_INPLACE_DENY = ["yq -i*", "yq --in-place*"]

// --- Criterion 3: test.md's verification commands -----------------------------
const TEST_SHELL_ALLOW = ["npm run typecheck*", "npm run check*", "npx tsc *",
  "npx svelte-check *", "jq *", "sqlite3 -readonly *"]

// --- Criterion 4: per-agent gaps closed ---------------------------------------
const PER_AGENT_ALLOW = {
  implement: ["npx vitest *", "node .gitnexus/* *", "yq *"],
  verify: ["npx vitest *"],
  review: ["yq *", "tr *"],
  critic: ["git blame *"],
}

// --- Criterion 6: resources no subagent may shell-allow -----------------------
const DANGEROUS_SHELL_ALLOW = [
  /(^|.*\s)(sh|bash|zsh) -c/,
  // Patterns are anchored at `^` because an allow resource is a command prefix:
  // a dangerous grant always starts the resource. That is why `nix eval *`,
  // which other criteria mandate as an allow, needs no lookbehind exemption
  // from `^eval\b` — it does not start with `eval`. Anchoring also closes the
  // inline-code interpreter gap `\beval\b` missed: `node -e`, `python -c` and
  // friends execute arbitrary code without ever naming `eval`.
  /^eval\b/,
  /^node -e\b/,
  /^node --eval\b/,
  /^node --print\b/,
  /^perl -e\b/,
  /^ruby -e\b/,
  /^python3? -c\b/,
  /^php -r\b/,
  /^sudo\b/,
  /^rm\b/,
  /^dd\b/,
  /^chmod\b/,
  /^chown\b/,
  /^curl\b/,
  /^wget\b/,
  /^nc\b/,
  /^ssh\b/,
  /^scp\b/,
  /\bgit push\b/,
  /\bgit -C .*push/,
  /^npm (publish|uninstall|link)\b/,
  /^pnpm publish\b/,
  /^yarn publish\b/,
  /^kill\b/,
  /^systemctl\b/,
  /^nix (flake update|run|profile)\b/,
]

// --- Criterion 9: non-shell rule actions frozen per agent ---------------------
// The actions whose rules the criteria freeze. `read` and `skill` appear in no
// current frontmatter, so freezing them catches a new rule of those kinds.
const NON_SHELL_ACTIONS = ["edit", "write", "patch", "read", "external_directory",
  "subagent", "skill"]
const FORBIDDEN_SHELL_ALLOW = ["*", "git push *"]

// Every resource criteria 1-4 add, grouped by the file that must carry it.
// Criterion 5 checks placement of exactly this set.
function addedResources() {
  const perFile = new Map()
  const add = (name, resources) => {
    const list = perFile.get(name) ?? []
    perFile.set(name, [...list, ...resources])
  }
  for (const name of WORKERS) add(name, COMMON_ALLOW)
  add("test", TEST_SHELL_ALLOW)
  for (const [name, resources] of Object.entries(PER_AGENT_ALLOW)) add(name, resources)
  return perFile
}

async function subagentNames() {
  return helperSubagentNames(repo, WORKERS.length,
    "agents/ no longer contains the expected subagent files")
}

// Index of the first rule matching action/effect and optionally resource.
function ruleIndex(rules, predicate) {
  return rules.findIndex(predicate)
}

// --- Criterion 1: common helpers allowed in all eight workers -----------------
test("criterion 1: the eight worker agents allow echo, printf, and sed -n", async () => {
  // Falsifier: any of `echo *`, `printf *`, `sed -n *` missing as an
  // `action: shell` / `effect: allow` rule in one of the eight files, present
  // with `effect: deny`, or recorded under an action other than `shell`.
  const offenders = []
  for (const name of WORKERS) {
    const rules = await agentRules(repo, name)
    for (const resource of COMMON_ALLOW) {
      if (!findRule(rules, "shell", resource, "allow"))
        offenders.push(`agents/${name}.md has no action: shell / resource: "${resource}" / effect: allow rule`)
    }
  }
  assert.deepEqual(offenders, [], `criterion 1:\n${offenders.join("\n")}`)
})

// --- Criterion 2: in-place write guard ----------------------------------------
test("criterion 2: each worker denies sed in-place writes after its sed -n allow", async () => {
  // Falsifier: any of `sed -n -i*`, `sed -n --in-place*`, `sed -n * -i*`,
  // `sed -n * --in-place*` missing as an `action: shell` / `effect: deny` rule
  // in one of the eight files, or that deny placed at an array index at or
  // before the file's `sed -n *` allow, so the allow wins under
  // last-match-wins and in-place edits become reachable.
  const offenders = []
  for (const name of WORKERS) {
    const rules = await agentRules(repo, name)
    const allowIndex = ruleIndex(rules,
      (r) => r.action === "shell" && r.resource === "sed -n *" && r.effect === "allow")
    if (allowIndex < 0) {
      offenders.push(`agents/${name}.md has no action: shell / resource: "sed -n *" / effect: allow rule to order against`)
      continue
    }
    for (const resource of INPLACE_DENY) {
      const denyIndex = ruleIndex(rules,
        (r) => r.action === "shell" && r.resource === resource && r.effect === "deny")
      if (denyIndex < 0) {
        offenders.push(`agents/${name}.md has no action: shell / resource: "${resource}" / effect: deny rule`)
      } else if (denyIndex <= allowIndex) {
        offenders.push(`agents/${name}.md denies "${resource}" at index ${denyIndex}, at or before the "sed -n *" allow at index ${allowIndex}`)
      }
    }
  }
  assert.deepEqual(offenders, [], `criterion 2:\n${offenders.join("\n")}`)
})

test("criterion 2: every agents/*.md that allows yq denies its in-place forms", async () => {
  // Falsifier: an agent file that has an `action: shell` / `effect: allow` rule
  // for `yq *` but no `action: shell` / `effect: deny` rule for `yq -i*` or
  // `yq --in-place*`, or one of those denies placed at an array index at or
  // before the allow, so `yq -i '.x=1' f.yml` wins under last-match-wins and
  // writes files in place from inside a sandbox whose `edit` rule is denied.
  // The file list is derived from the tree, so a future `yq *` grant is covered
  // without editing this test.
  const dir = join(repo, "agents")
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort()
  const offenders = []
  const granted = []
  for (const file of files) {
    const name = file.replace(/\.md$/, "")
    const rules = await agentRules(repo, name)
    const allowIndex = ruleIndex(rules,
      (r) => r.action === "shell" && r.resource === YQ_ALLOW && r.effect === "allow")
    if (allowIndex < 0) continue
    granted.push(file)
    for (const resource of YQ_INPLACE_DENY) {
      const denyIndex = ruleIndex(rules,
        (r) => r.action === "shell" && r.resource === resource && r.effect === "deny")
      if (denyIndex < 0) {
        offenders.push(`agents/${file} has no action: shell / resource: "${resource}" / effect: deny rule`)
      } else if (denyIndex <= allowIndex) {
        offenders.push(`agents/${file} denies "${resource}" at index ${denyIndex}, at or before the "${YQ_ALLOW}" allow at index ${allowIndex}`)
      }
    }
  }
  assert.ok(granted.length > 0,
    `criterion 2: no agents/*.md allows action: shell resource: "${YQ_ALLOW}"; the enumeration is not guarding anything`)
  assert.deepEqual(offenders, [], `criterion 2:\n${offenders.join("\n")}`)
})

test("criterion 2: no agents/*.md allows a sed -i or yq -i in-place command", async () => {
  // Falsifier: an `action: shell` / `effect: allow` rule whose resource begins
  // `sed -i` or `yq -i` in any agent file, which hands in-place file rewriting
  // to agents that are meant to be read-only or narrowly scoped.
  const dir = join(repo, "agents")
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort()
  const offenders = []
  for (const file of files) {
    const rules = await agentRules(repo, file.replace(/\.md$/, ""))
    for (const rule of rules) {
      if (rule.action !== "shell" || rule.effect !== "allow") continue
      if (rule.resource.startsWith("sed -i") || rule.resource.startsWith("yq -i"))
        offenders.push(`agents/${file} allows action: shell resource: "${rule.resource}"`)
    }
  }
  assert.deepEqual(offenders, [], `criterion 2:\n${offenders.join("\n")}`)
})

// --- Criterion 3: test.md verification commands -------------------------------
test("criterion 3: agents/test.md allows its verification commands", async () => {
  // Falsifier: any of `npm run typecheck*`, `npm run check*`, `npx tsc *`,
  // `npx svelte-check *`, `jq *`, `sqlite3 -readonly *` missing as an
  // `action: shell` / `effect: allow` rule in agents/test.md, present with
  // `effect: deny`, or recorded under an action other than `shell`.
  const rules = await agentRules(repo, "test")
  for (const resource of TEST_SHELL_ALLOW) {
    assert.ok(findRule(rules, "shell", resource, "allow"),
      `criterion 3: agents/test.md has no action: shell / resource: "${resource}" / effect: allow rule`)
  }
})

// --- Criterion 4: per-agent gaps closed ---------------------------------------
for (const [name, resources] of Object.entries(PER_AGENT_ALLOW)) {
  test(`criterion 4: agents/${name}.md allows ${resources.join(", ")}`, async () => {
    // Falsifier: any listed resource missing as an `action: shell` /
    // `effect: allow` rule in agents/${name}.md, present with `effect: deny`,
    // or recorded under an action other than `shell`.
    const rules = await agentRules(repo, name)
    for (const resource of resources) {
      assert.ok(findRule(rules, "shell", resource, "allow"),
        `criterion 4: agents/${name}.md has no action: shell / resource: "${resource}" / effect: allow rule`)
    }
  })
}

// --- Criterion 5: placement after the catch-all shell deny --------------------
test("criterion 5: every new allow is ordered after the file's shell \"*\" deny", async () => {
  // Falsifier: one of the criterion 1-4 resources placed at an array index at
  // or before that file's `action: shell` / `resource: "*"` / `effect: deny`
  // rule, which makes the grant inert because the last match wins.
  const offenders = []
  for (const [name, resources] of addedResources()) {
    const rules = await agentRules(repo, name)
    const denyIndex = ruleIndex(rules,
      (r) => r.action === "shell" && r.resource === "*" && r.effect === "deny")
    if (denyIndex < 0) {
      offenders.push(`agents/${name}.md has no action: shell / resource: "*" / effect: deny rule to order against`)
      continue
    }
    for (const resource of resources) {
      const index = ruleIndex(rules,
        (r) => r.action === "shell" && r.resource === resource && r.effect === "allow")
      if (index < 0) {
        offenders.push(`agents/${name}.md has no action: shell / resource: "${resource}" / effect: allow rule to place`)
      } else if (index <= denyIndex) {
        offenders.push(`agents/${name}.md allows "${resource}" at index ${index}, at or before the shell "*" deny at index ${denyIndex}`)
      }
    }
  }
  assert.deepEqual(offenders, [], `criterion 5:\n${offenders.join("\n")}`)
})

// --- Criterion 6: dangerous-allow content guard -------------------------------
test("criterion 6: no mode: subagent agent allows a dangerous shell command", async () => {
  // Falsifier: any agent whose frontmatter declares `mode: subagent` gaining a
  // bare `eval`, or an inline-code interpreter flag (`node -e`, `python -c`,
  // `perl -e`, `ruby -e`, `php -r`), as an `action: shell` / `effect: allow`
  // rule, or any other dangerous pattern in the list (shell -c, sudo, rm, dd,
  // chmod, chown, curl, wget, nc, ssh,
  // scp, git push, git -C … push, npm/pnpm/yarn publish, kill, systemctl, nix
  // flake update/run/profile). agents/orchestrator.md allows `git push *` but
  // is `mode: primary`, so the mode filter — never a hardcoded name skip — is
  // what keeps it out of scope.
  const offenders = []
  for (const name of await subagentNames()) {
    const rules = await agentRules(repo, name)
    for (const rule of rules) {
      if (rule.action !== "shell" || rule.effect !== "allow") continue
      for (const pattern of DANGEROUS_SHELL_ALLOW) {
        if (pattern.test(rule.resource))
          offenders.push(`agents/${name}.md allows action: shell resource: "${rule.resource}" (matches ${pattern})`)
      }
    }
  }
  assert.deepEqual(offenders, [], `criterion 6:\n${offenders.join("\n")}`)
})

// --- Criterion 8: directory-selection guidance in AGENTS.md -------------------
test("criterion 8: AGENTS.md Shell commands tells agents to use workdir", async () => {
  // Falsifier: the guidance bullet removed from AGENTS.md's "## Shell commands"
  // section, moved to another file, or reduced to a bullet that names only one
  // of the two rejected forms (`cd <path> &&`, `git -C <path>`) or never names
  // the `workdir` parameter.
  const text = await readFile(join(repo, "AGENTS.md"), "utf8")
  const section = text.match(/^## Shell commands\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)
  assert.ok(section, 'AGENTS.md has no "## Shell commands" section')
  // AGENTS.md wraps at ~80 columns, so a bullet's mentions legitimately land on
  // different physical lines. Evaluate each bullet as a unit: its `- ` line plus
  // the indented continuation lines up to the next blank line or next `- `.
  const lines = section[1].split(/\r?\n/)
  const bullets = []
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*-\s/.test(lines[i])) continue
    const parts = [lines[i]]
    while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1])) parts.push(lines[++i])
    bullets.push(parts.join(" ").replace(/\s+/g, " "))
  }
  const withWorkdir = bullets.filter((bullet) => bullet.includes("workdir"))
  assert.ok(withWorkdir.length > 0,
    'criterion 8: no "## Shell commands" bullet mentions `workdir`')
  const guidance = withWorkdir.find((bullet) =>
    bullet.includes("cd <path> &&") && bullet.includes("git -C <path>"))
  assert.ok(guidance,
    'criterion 8: no "## Shell commands" bullet mentions both `cd <path> &&` and `git -C <path>` alongside `workdir`')
})

// --- Criterion 9: keep-properties ---------------------------------------------
// `git diff --quiet <base> HEAD` needs a base ref that exists where the suite
// runs. CI checks out refs/pull/N/merge with fetch-depth 1: no `main`, no
// `origin/main`, but HEAD^1 is the base branch tip. The shared resolver picks
// the first candidate that resolves; `git rev-parse --verify` is the check, and
// a non-zero exit means the candidate is not a ref here.
function refExists(ref) {
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
      { cwd: repo, stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

// Returns the resolved base ref, or null when no candidate resolves. Callers
// must SKIP with `baseRefSkipReason()` — an unresolvable base means the
// comparison never ran, which is neither a pass nor an error.
function baseRefOrNull() {
  return resolveBaseRef(BASE_REF_CANDIDATES, refExists)
}

function baseRefSkipReason() {
  return "criterion 9: skipped — no base ref resolves among "
    + BASE_REF_CANDIDATES.join(", ") + "; the pre-change comparison did not run"
}

test("criterion 9: opencode.json is byte-identical to its pre-change state", async (t) => {
  // Falsifier: any commit on this branch touching opencode.json — the widening
  // is agent-frontmatter only, so a change here means the global config was
  // edited instead. Baseline is the resolved base ref, not HEAD: a
  // working-tree-versus-HEAD probe is trivially clean once the work is
  // committed, so it cannot catch the regression it exists to catch.
  const base = baseRefOrNull()
  if (!base) return t.skip(baseRefSkipReason())
  const { code } = await run("git", ["diff", "--quiet", base, "HEAD", "--", "opencode.json"], { cwd: repo })
    .then(() => ({ code: 0 }))
    .catch((err) => ({ code: err.code }))
  assert.equal(code, 0,
    `criterion 9: opencode.json differs from ${base} (git diff --quiet ${base} HEAD -- opencode.json)`)
})

// Frozen snapshot of every non-shell rule per subagent file, transcribed from
// the pre-change tree as ordered `action|resource|effect` triples. Widening the
// shell allowlist must leave these untouched, in this order.
const NON_SHELL_SNAPSHOT = {
  critic: [
    "edit|*|deny", "kindex*|*|deny", "kindex_show|*|allow", "gitnexus*|*|deny",
  ],
  "eval-coder": [
    "edit|*|deny", "edit|./**|allow",
    "edit|/Users/shawn/Projects/model-eval/workspaces/**|allow",
    "write|*|deny", "write|./**|allow",
    "write|/Users/shawn/Projects/model-eval/workspaces/**|allow",
    "patch|*|deny", "patch|./**|allow",
    "patch|/Users/shawn/Projects/model-eval/workspaces/**|allow",
    "subagent|*|deny",
  ],
  implement: [
    "edit|*|allow", "edit|ACCEPTANCE.md|deny", "edit|**/ACCEPTANCE.md|deny",
    "edit|**/*.test.*|deny", "edit|**/*.spec.*|deny", "edit|**/test_*.py|deny",
    "edit|**/*_test.py|deny", "edit|**/tests/**|deny", "edit|**/__tests__/**|deny",
    "postgres*|*|deny", "sentry*|*|deny", "svelte*|*|allow", "kindex*|*|deny",
    "kindex_show|*|allow", "gitnexus*|*|deny",
  ],
  proportionality: [
    "edit|*|deny", "kindex*|*|deny", "kindex_show|*|allow", "gitnexus*|*|deny",
    "gitnexus_query|*|allow", "gitnexus_context|*|allow", "gitnexus_impact|*|allow",
  ],
  refute: [
    "edit|*|deny", "kindex*|*|deny", "kindex_show|*|allow", "gitnexus*|*|deny",
    "gitnexus_context|*|allow", "gitnexus_impact|*|allow",
  ],
  review: [
    "edit|*|deny", "kindex*|*|deny", "kindex_show|*|allow", "gitnexus*|*|deny",
    "gitnexus_query|*|allow", "gitnexus_context|*|allow", "gitnexus_impact|*|allow",
  ],
  scout: [
    "edit|*|deny", "webfetch|*|deny", "websearch|*|deny", "kindex*|*|deny",
    "kindex_search|*|allow", "kindex_show|*|allow", "kindex_ask|*|allow",
    "kindex_context|*|allow", "gitnexus*|*|deny", "gitnexus_query|*|allow",
    "gitnexus_context|*|allow", "gitnexus_impact|*|allow", "gitnexus_list_repos|*|allow",
  ],
  test: [
    "edit|*|deny", "edit|ACCEPTANCE.md|allow", "edit|**/ACCEPTANCE.md|allow",
    "edit|**/*.test.*|allow", "edit|**/*.spec.*|allow", "edit|**/test_*.py|allow",
    "edit|**/*_test.py|allow", "edit|**/tests/**|allow", "edit|**/__tests__/**|allow",
    "kindex*|*|deny", "kindex_show|*|allow", "gitnexus*|*|deny",
  ],
  verify: [
    "edit|*|deny", "external_directory|/opt/*|deny", "external_directory|/usr/*|deny",
    "external_directory|/etc/*|deny", "kindex*|*|deny", "kindex_show|*|allow",
    "gitnexus*|*|deny",
  ],
  "wt-cleanup": [
    "edit|*|deny", "subagent|*|deny", "kindex*|*|deny", "gitnexus*|*|deny",
  ],
}

test("criterion 9: no agent file changes a non-shell rule", async () => {
  // Falsifier: a subagent file gaining, losing, reordering, or altering any
  // non-shell rule — a flipped effect (an edit deny becoming allow), an edited
  // resource, a removed kindex/gitnexus deny, or a brand-new edit/write/patch/
  // read/external_directory/subagent/skill rule. The criteria scope the freeze
  // to the named actions plus the namespaced tool actions, so shell rules are
  // the only ones the widening may touch.
  const offenders = []
  for (const name of await subagentNames()) {
    const rules = await agentRules(repo, name)
    const actual = rules
      .filter((r) => r.action !== "shell")
      .map((r) => `${r.action}|${r.resource}|${r.effect}`)
    const expected = NON_SHELL_SNAPSHOT[name]
    assert.ok(expected,
      `criterion 9: agents/${name}.md is a new subagent file with no frozen non-shell snapshot:\n  actual: ${actual.join(", ")}`)
    assert.deepEqual(actual, expected,
      `criterion 9: agents/${name}.md non-shell rules changed`)
  }
})

test("criterion 9: no subagent allows shell \"*\" or git push", async () => {
  // Falsifier: an `action: shell` / `effect: allow` rule with resource `*` (a
  // catch-all that makes every deny moot) or `git push *` in a `mode: subagent`
  // agent file.
  const offenders = []
  for (const name of await subagentNames()) {
    const rules = await agentRules(repo, name)
    for (const rule of rules) {
      if (rule.action !== "shell" || rule.effect !== "allow") continue
      if (FORBIDDEN_SHELL_ALLOW.includes(rule.resource))
        offenders.push(`agents/${name}.md allows action: shell resource: "${rule.resource}"`)
    }
  }
  assert.deepEqual(offenders, [], `criterion 9:\n${offenders.join("\n")}`)
})

test("criterion 9: agents/review.md keeps its edit \"*\" deny", async () => {
  // Falsifier: review's `edit` "*" deny flipped to allow or deleted, letting the
  // final-gate agent modify the work it judges.
  const rules = await agentRules(repo, "review")
  assert.ok(findRule(rules, "edit", "*", "deny"),
    'criterion 9: agents/review.md no longer denies action: edit resource: "*"')
})

test("criterion 9: tests/worker-shell-permissions.test.js is unchanged", async (t) => {
  // Falsifier: that test file edited by a commit on this branch (weakening a
  // keep-property there) rather than left passing on its own. Evidence is
  // `git diff --quiet <base> HEAD`; HEAD alone is trivially clean post-commit.
  const path = "tests/worker-shell-permissions.test.js"
  const base = baseRefOrNull()
  if (!base) return t.skip(baseRefSkipReason())
  const { code } = await run("git", ["diff", "--quiet", base, "HEAD", "--", path], { cwd: repo })
    .then(() => ({ code: 0 }))
    .catch((err) => ({ code: err.code }))
  assert.equal(code, 0,
    `criterion 9: ${path} differs from ${base} (git diff --quiet ${base} HEAD -- ${path})`)
})

// --- Resolver unit coverage: pure function, injected candidate list -----------
// Falsifier for all three: a resolver that returns a candidate `verify`
// rejected, ignores BASE_REF, or invents a fallback ref instead of null.
test("resolver: first resolvable candidate wins", () => {
  const seen = []
  const base = resolveBaseRef(["nope", "second", "third"], (ref) => {
    seen.push(ref)
    return ref === "second"
  })
  assert.equal(base, "second")
  assert.deepEqual(seen, ["nope", "second"])
})

test("resolver: BASE_REF beats main when set and resolvable", () => {
  const prev = process.env.BASE_REF
  process.env.BASE_REF = "some-base"
  try {
    const base = resolveBaseRef(BASE_REF_CANDIDATES, (ref) => ref === "some-base" || ref === "main")
    assert.equal(base, "some-base")
  } finally {
    if (prev === undefined) delete process.env.BASE_REF
    else process.env.BASE_REF = prev
  }
})

test("resolver: all-unresolvable yields null, every candidate tried in order", () => {
  const prev = process.env.BASE_REF
  delete process.env.BASE_REF
  try {
    const seen = []
    const base = resolveBaseRef(BASE_REF_CANDIDATES, (ref) => {
      seen.push(ref)
      return false
    })
    assert.equal(base, null)
    assert.deepEqual(seen, ["main", "origin/main", "HEAD^1"])
  } finally {
    if (prev !== undefined) process.env.BASE_REF = prev
  }
})
