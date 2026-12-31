import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { readdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { promisify } from "node:util"

// Contract tests for the read-only `nix` allowance on four worker agents
// (ACCEPTANCE.md criteria 5-7). Expected values are literal contract strings
// transcribed from the criteria, never read back out of agents/*.md. The agent
// files are parsed as TEXT with a small local frontmatter-rule helper; no test
// here runs `nix`, `make`, or the network.
//
// Red-behavior for the two inspection-only agents (review, proportionality)
// while they still carry the `nix build *` allowance (amended criteria 5, 6).
const repo = join(dirname(fileURLToPath(import.meta.url)), "..")
const run = promisify(execFile)

// --- Criterion 5: the exact allowlist each in-scope agent must carry ---------
// Split to match the criterion's two halves: the nix-namespaced set is exact
// per agent, while jq/rg are membership requirements (a shell-allow nix filter
// can never see them). `nix build *` is derivation builds — arbitrary execution,
// network on input fetch, store writes — so only verify and implement may carry
// it; review and proportionality are inspection-only.
const NIX_ALLOW_BUILD = ["nix build *", "nix eval *", "nix flake show *"]
const NIX_ALLOW_READONLY = ["nix eval *", "nix flake show *"]
const NIX_ALLOW = {
  verify: NIX_ALLOW_BUILD,
  implement: NIX_ALLOW_BUILD,
  review: NIX_ALLOW_READONLY,
  proportionality: NIX_ALLOW_READONLY,
}
const NON_NIX_ALLOW = ["jq *", "rg *"]
const IN_SCOPE = ["verify", "implement", "review", "proportionality"]
const BUILD_FORBIDDEN_AGENTS = ["review", "proportionality"]

// --- Criterion 6: resources no agent may allow -------------------------------
const FORBIDDEN = ["nix flake update", "nix run *", "nix profile *",
  "nix-collect-garbage*", "nixos-rebuild *", "home-manager *"]

// --- Criterion 7: keep-properties ---------------------------------------------
// "every subagent" is the set with `mode: subagent` in its frontmatter; the
// primary agent has no catch-all shell deny and is out of scope here.
const SUBAGENT_MODE = /^mode:\s*subagent\s*$/m
const UNTOUCHED = ["test", "scout", "critic", "refute"]
const IMPLEMENT_EDIT_DENY = ["ACCEPTANCE.md", "**/ACCEPTANCE.md", "**/*.test.*",
  "**/*.spec.*", "**/test_*.py", "**/*_test.py", "**/tests/**"]

// Extracts the `permissions:` list of {action, resource, effect} rules from an
// agent's frontmatter as an array of plain objects. Text parsing only: the list
// is a flat sequence of `- action:` entries, so no YAML dependency is needed.
function permissionRules(md, path) {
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
  for (const rule of rules) {
    for (const key of ["action", "resource", "effect"]) {
      assert.ok(rule[key] !== undefined,
        `${path}: a permissions rule is missing \`${key}\`: ${JSON.stringify(rule)}`)
    }
  }
  return rules
}

async function agentRules(name) {
  const path = `agents/${name}.md`
  return permissionRules(await readFile(join(repo, path), "utf8"), path)
}

// Reads an agent file and returns { text, rules } only when it declares
// `mode: subagent`; non-subagent agents (the primary) are skipped by the
// keep-property tests that the criteria scope to subagents.
async function agentFile(name) {
  const path = `agents/${name}.md`
  const text = await readFile(join(repo, path), "utf8")
  return { path, text, rules: permissionRules(text, path) }
}

async function subagentNames() {
  const dir = join(repo, "agents")
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort()
  const names = []
  for (const file of files) {
    const text = await readFile(join(dir, file), "utf8")
    if (SUBAGENT_MODE.test(text)) names.push(file.replace(/\.md$/, ""))
  }
  assert.ok(names.length >= IN_SCOPE.length + UNTOUCHED.length,
    "agents/ no longer contains the expected subagent files")
  return names
}

function findRule(rules, action, resource, effect) {
  return rules.find((r) => r.action === action && r.resource === resource && r.effect === effect)
}

// --- Criterion 5: exact per-agent nix/jq/rg shell allowlist -------------------
for (const name of IN_SCOPE) {
  test(`criterion 5: agents/${name}.md allowlists exactly its read-only nix/jq/rg resources`, async () => {
    // Falsifier: a missing expected allow rule (e.g. `nix eval *`), one of the
    // expected resources demoted to `effect: deny`, an extra `nix *` or
    // `nix flake update *` resource added to the nix set, `nix build *` added
    // to review/proportionality, or a rule recorded under an action other
    // than `shell`.
    const expected = NIX_ALLOW[name]
    const rules = await agentRules(name)
    const allowedNix = rules
      .filter((r) => r.action === "shell" && r.effect === "allow" && /^nix\b/.test(r.resource))
      .map((r) => r.resource)
      .sort()
    assert.deepEqual(allowedNix, [...expected].sort(),
      `criterion 5: agents/${name}.md shell-allow nix resources must be exactly ${expected.join(", ")}`)
    for (const resource of [...expected, ...NON_NIX_ALLOW]) {
      assert.ok(findRule(rules, "shell", resource, "allow"),
        `criterion 5: agents/${name}.md has no action: shell / resource: "${resource}" / effect: allow rule`)
    }
  })
}

// --- Criterion 6: no agent allows a mutating nix/home-manager command --------
test("criterion 6: no agents/*.md allows a mutating nix or home-manager command", async () => {
  // Falsifier: any of the six resources appearing as effect: allow in any agent
  // file, including a broad `nix *` allow that would match them.
  const dir = join(repo, "agents")
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort()
  assert.ok(files.length >= IN_SCOPE.length + UNTOUCHED.length,
    "agents/ no longer contains the expected agent files")
  const offenders = []
  for (const file of files) {
    const rules = await agentRules(file.replace(/\.md$/, ""))
    for (const rule of rules) {
      if (rule.effect !== "allow") continue
      for (const bad of FORBIDDEN) {
        const broad = rule.resource === "nix *" || rule.resource === "nix"
        if (rule.resource === bad || broad) {
          offenders.push(`agents/${file} allows "${rule.resource}" (forbidden: "${bad}")`)
        }
      }
    }
  }
  assert.deepEqual(offenders, [], `criterion 6: forbidden allow rules found:\n${offenders.join("\n")}`)
})

test("criterion 6: agents/review.md and agents/proportionality.md do not allow nix build", async () => {
  // Falsifier: an `action: shell` / `nix build *` / `effect: allow` rule in
  // either inspection-only agent, or a broad `nix *`/`nix` allow there, which
  // would hand derivation builds (arbitrary execution, network, store writes)
  // to agents that only inspect flake attributes.
  const offenders = []
  for (const name of BUILD_FORBIDDEN_AGENTS) {
    const rules = await agentRules(name)
    for (const rule of rules) {
      if (rule.effect !== "allow" || rule.action !== "shell") continue
      if (rule.resource === "nix build *" || rule.resource === "nix *" || rule.resource === "nix")
        offenders.push(`agents/${name}.md allows "${rule.resource}"`)
    }
  }
  assert.deepEqual(offenders, [],
    `criterion 6: nix build must not be shell-allowed in review/proportionality:\n${offenders.join("\n")}`)
})

// --- Criterion 7: keep-properties --------------------------------------------
test("criterion 7: every subagent keeps its shell \"*\" deny default", async () => {
  // Falsifier: the catch-all shell deny removed or flipped to allow in any
  // subagent, which would make every unlisted command (including the criterion 6
  // set) reachable.
  const missing = []
  for (const name of await subagentNames()) {
    const { path, rules } = await agentFile(name)
    if (!findRule(rules, "shell", "*", "deny")) missing.push(path)
  }
  assert.deepEqual(missing, [],
    `criterion 7: subagents missing the shell "*" effect: deny default rule:\n${missing.join("\n")}`)
})

test("criterion 7: agents/verify.md keeps its edit deny", async () => {
  // Falsifier: verify's `edit` "*" deny flipped to allow or deleted, letting the
  // checker agent modify the work it judges.
  const rules = await agentRules("verify")
  assert.ok(findRule(rules, "edit", "*", "deny"),
    'criterion 7: agents/verify.md no longer denies action: edit resource: "*"')
})

test("criterion 7: agents/implement.md keeps its edit allow and test-file edit denies", async () => {
  // Falsifier: implement's blanket edit allow removed (it could no longer write
  // code), or any of its test-file / ACCEPTANCE.md edit denies removed (it could
  // then rewrite the tests that gate it).
  const rules = await agentRules("implement")
  assert.ok(findRule(rules, "edit", "*", "allow"),
    'criterion 7: agents/implement.md no longer allows action: edit resource: "*"')
  for (const resource of IMPLEMENT_EDIT_DENY) {
    assert.ok(findRule(rules, "edit", resource, "deny"),
      `criterion 7: agents/implement.md lost its edit deny for "${resource}"`)
  }
})

// --- Criterion 9: implement may run targeted node tests -----------------------
test("criterion 9: implement allows node --test and verify/test keep theirs", async () => {
  // Falsifier: no `action: shell` / `node --test *` / `effect: allow` rule in
  // agents/implement.md (the current state), that rule present with
  // `effect: deny`, or recorded under an action other than `shell`; and, for
  // the keep-half, the same rule removed or flipped in verify.md or test.md.
  const NODE_TEST = "node --test *"
  const implement = await agentRules("implement")
  assert.ok(findRule(implement, "shell", NODE_TEST, "allow"),
    `criterion 9: agents/implement.md has no action: shell / resource: "${NODE_TEST}" / effect: allow rule`)
  assert.ok(!findRule(implement, "shell", NODE_TEST, "deny"),
    `criterion 9: agents/implement.md must not deny action: shell resource: "${NODE_TEST}"`)
  for (const name of ["verify", "test"]) {
    const rules = await agentRules(name)
    assert.ok(findRule(rules, "shell", NODE_TEST, "allow"),
      `criterion 9: agents/${name}.md no longer allows action: shell / resource: "${NODE_TEST}"`)
  }
})

test("criterion 7: agents/test.md, scout.md, critic.md, refute.md are byte-for-byte unchanged", async () => {
  // Falsifier: any byte change to the four out-of-scope agent files. Evidence is
  // `git diff --quiet HEAD -- <paths>` against the committed blobs, so an
  // unrelated dirty working-tree file cannot turn this red.
  const paths = UNTOUCHED.map((n) => `agents/${n}.md`)
  const { stdout } = await run("git", ["ls-files", "--", ...paths], { cwd: repo })
  const tracked = stdout.split("\n").filter((l) => l.length > 0).sort()
  assert.deepEqual(tracked, [...paths].sort(),
    "criterion 7: one of the out-of-scope agent files is not tracked at HEAD")

  const { code } = await run("git", ["diff", "--quiet", "HEAD", "--", ...paths], { cwd: repo })
    .then(() => ({ code: 0 }))
    .catch((err) => ({ code: err.code }))
  assert.equal(code, 0,
    `criterion 7: an out-of-scope agent file differs from its committed blob (git diff --quiet HEAD -- ${paths.join(" ")})`)
})
