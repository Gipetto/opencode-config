import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { agentRules, assertRuleShape, findRule } from "./helpers/permission-rules.js"

// Contract tests for the worker-permission widening (ACCEPTANCE.md criteria
// 1-6). Expected values are literal contract strings transcribed from the
// criteria, never read back out of opencode.json or agents/*.md. Both files
// are parsed as TEXT (JSON rules via JSON.parse of the config text, agent
// rules via the shared frontmatter-rule helper); no test here runs a
// command, an agent, or the network.
//
// Red-behavior for criteria 3 and 4 while agents/review.md and
// agents/verify.md still lack the new allowlist entries.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..")

// --- Criterion 1/2: opencode.json external_directory rules -------------------
const WIDEN_RESOURCE = "~/.config/opencode.*"
const ASK_RESOURCE = "*"

// --- Criterion 3/4: new agent shell allowlist entries -------------------------
const REVIEW_SHELL_ALLOW = ["node --test *", "bash -n *", "git rev-parse *"]
const VERIFY_SHELL_ALLOW = ["git ls-tree *"]

// --- Criterion 6: resources neither agent may shell-allow ---------------------
const FORBIDDEN_SHELL_ALLOW_RESOURCES = ["*", "git push *"]

async function configRules() {
  const path = "opencode.json"
  const config = JSON.parse(await readFile(join(repo, path), "utf8"))
  assert.ok(Array.isArray(config.permissions),
    `${path} has no top-level \`permissions\` array`)
  assertRuleShape(config.permissions, path)
  return config.permissions
}

// --- Criterion 1: the landed worktree widening stays in place -----------------
test("criterion 1: opencode.json allows external_directory for ~/.config/opencode.*", async () => {
  // Falsifier: the `external_directory` / `~/.config/opencode.*` / `allow`
  // rule deleted from opencode.json, its effect flipped to ask or deny, or
  // its resource narrowed so sibling worktrees (`~/.config/opencode.*`) no
  // longer match — reintroducing the auto-deny for background workers.
  const rules = await configRules()
  assert.ok(findRule(rules, "external_directory", WIDEN_RESOURCE, "allow"),
    `criterion 1: opencode.json has no action: external_directory / resource: "${WIDEN_RESOURCE}" / effect: allow rule`)
})

// --- Criterion 2: the default ask is not removed by the widening --------------
test("criterion 2: opencode.json keeps the external_directory \"*\" ask default", async () => {
  // Falsifier: the `external_directory` / `*` / `ask` rule deleted or its
  // effect changed (allow would open every outside path; deny would break
  // the interactive prompt). The widening must be an exception, not a new
  // default.
  const rules = await configRules()
  assert.ok(findRule(rules, "external_directory", ASK_RESOURCE, "ask"),
    'criterion 2: opencode.json no longer has action: external_directory / resource: "*" / effect: ask')
})

// --- Criterion 3: review's new shell allowlist --------------------------------
test("criterion 3: agents/review.md allows node --test, bash -n, and git rev-parse", async () => {
  // Falsifier: any of the three resources missing as an `action: shell` /
  // `effect: allow` rule, present with `effect: deny`, or recorded under an
  // action other than `shell`.
  const rules = await agentRules(repo, "review")
  for (const resource of REVIEW_SHELL_ALLOW) {
    assert.ok(findRule(rules, "shell", resource, "allow"),
      `criterion 3: agents/review.md has no action: shell / resource: "${resource}" / effect: allow rule`)
  }
})

// --- Criterion 4: verify's new shell allowlist entry ---------------------------
test("criterion 4: agents/verify.md allows git ls-tree", async () => {
  // Falsifier: no `action: shell` / `git ls-tree *` / `effect: allow` rule in
  // agents/verify.md, that rule present with `effect: deny`, or recorded
  // under an action other than `shell`.
  const rules = await agentRules(repo, "verify")
  assert.ok(findRule(rules, "shell", VERIFY_SHELL_ALLOW[0], "allow"),
    `criterion 4: agents/verify.md has no action: shell / resource: "${VERIFY_SHELL_ALLOW[0]}" / effect: allow rule`)
})

// --- Criterion 5: review keeps its edit deny -----------------------------------
test("criterion 5: agents/review.md keeps its edit \"*\" deny", async () => {
  // Falsifier: review's `edit` "*" deny flipped to allow or deleted, letting
  // the final-gate agent modify the work it judges.
  const rules = await agentRules(repo, "review")
  assert.ok(findRule(rules, "edit", "*", "deny"),
    'criterion 5: agents/review.md no longer denies action: edit resource: "*"')
})

// --- Criterion 6: no catch-all shell allow, no git push allow -------------------
test("criterion 6: agents/review.md and agents/verify.md add no shell \"*\" or git push allow", async () => {
  // Falsifier: an `action: shell` / `effect: allow` rule with resource `*`
  // (a bare catch-all that would make every deny moot) or resource
  // `git push *` in either agent file.
  const offenders = []
  for (const name of ["review", "verify"]) {
    const rules = await agentRules(repo, name)
    for (const rule of rules) {
      if (rule.action !== "shell" || rule.effect !== "allow") continue
      if (FORBIDDEN_SHELL_ALLOW_RESOURCES.includes(rule.resource))
        offenders.push(`agents/${name}.md allows action: shell resource: "${rule.resource}"`)
    }
  }
  assert.deepEqual(offenders, [],
    `criterion 6: forbidden shell allow rules found:\n${offenders.join("\n")}`)
})
