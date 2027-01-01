import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"

// Shared parsers for the agent-frontmatter `permissions:` format, imported by
// every test file that reads agent rules. A format change must be edited here
// once, never in per-file copies.

// Extracts the `permissions:` list of {action, resource, effect} rules from an
// agent's frontmatter as an array of plain objects. Text parsing only: the
// list is a flat sequence of `- action:` entries, so no YAML dependency.
export function permissionRules(md, path) {
  const fm = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  assert.ok(fm, `${path} has no leading --- frontmatter block`)
  const block = fm[1].match(/^permissions:\r?\n([\s\S]*)$/m)
  assert.ok(block, `${path} frontmatter has no \`permissions:\` list`)
  const rules = []
  let current = null
  for (const line of block[1].split(/\r?\n/)) {
    if (!/^\s*\S/.test(line)) continue
    const item = line.match(/^\s*-\s+(action|resource|effect):\s*(.*?)\s*$/)
    if (item) {
      current = {}
      rules.push(current)
      current[item[1]] = item[2].replace(/^["']|["']$/g, "")
      continue
    }
    const key = line.match(/^\s+(action|resource|effect):\s*(.*?)\s*$/)
    if (key && current) {
      current[key[1]] = key[2].replace(/^["']|["']$/g, "")
      continue
    }
    current = null
  }
  assert.ok(rules.length > 0, `${path} \`permissions:\` list parsed to zero rules`)
  assertRuleShape(rules, path)
  return rules
}

// Asserts every rule carries action/resource/effect; `path` names the source
// in the failure message. Shared by permissionRules and config-rule tests.
export function assertRuleShape(rules, path) {
  for (const rule of rules) {
    for (const key of ["action", "resource", "effect"]) {
      assert.ok(rule[key] !== undefined,
        `${path}: a permissions rule is missing \`${key}\`: ${JSON.stringify(rule)}`)
    }
  }
}

export async function agentRules(repo, name) {
  const path = `agents/${name}.md`
  return permissionRules(await readFile(join(repo, path), "utf8"), path)
}

export function findRule(rules, action, resource, effect) {
  return rules.find((r) => r.action === action && r.resource === resource && r.effect === effect)
}

// Matches an agent file whose frontmatter declares `mode: subagent`. Shared by
// every test that scopes a check to subagents, so the mode declaration is
// recognised the same way everywhere.
export const SUBAGENT_MODE = /^mode:\s*subagent\s*$/m

// Names every `agents/*.md` file whose frontmatter declares `mode: subagent`,
// sorted. `minCount` is the caller's own floor — each suite derives it from the
// agents its criteria actually name — so the assertion fails with `message` when
// the directory no longer holds them.
// Ordered base-ref candidates for "pre-change state" comparisons. A GitHub
// Actions `pull_request` checkout sits on refs/pull/N/merge with fetch-depth 1:
// no local `main` and no `origin/main`, but HEAD^1 — the merge ref's FIRST
// parent — is the base branch tip, i.e. the real pre-change commit. The merge
// ref's second parent is the PR head, so it names the change itself, not the
// base.
// Verified against refs/pull/35/merge: first parent = refs/heads/main, second
// parent = refs/heads/worker-shell-allowlists.
export const BASE_REF_CANDIDATES = ["$BASE_REF", "main", "origin/main", "HEAD^1"]

// Resolves the base ref for keep-property git comparisons. Pure: `candidates`
// (an ordered list of candidate tokens) and `verify` (synchronous, true when a
// ref resolves to a commit) are injected, so unit tests need no git. A
// `$BASE_REF` token expands to process.env.BASE_REF only when that variable is
// set; unset or empty candidates are skipped. Returns the first candidate that
// `verify` accepts, or null when none does — callers must SKIP, never pass.
export function resolveBaseRef(candidates, verify) {
  for (const candidate of candidates) {
    let ref = candidate
    if (ref === "$BASE_REF") ref = process.env.BASE_REF
    if (!ref) continue
    if (verify(ref)) return ref
  }
  return null
}

export async function subagentNames(repo, minCount, message) {
  const dir = join(repo, "agents")
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort()
  const names = []
  for (const file of files) {
    const text = await readFile(join(dir, file), "utf8")
    if (SUBAGENT_MODE.test(text)) names.push(file.replace(/\.md$/, ""))
  }
  assert.ok(names.length >= minCount, message)
  return names
}
