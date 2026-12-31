import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

// Contract tests for the approved README split: README.md keeps the title,
// "## Models" and "## Repo" sections and gains pointers to WORKFLOW.md (agent
// roster, workflow, MCP servers, plugins, permissions, skills, AGENTS.md) and
// OPS.md (vendored tooling, server and proxy, Makefile, local embeddings).
// These tests are RED until the split is performed; they assert only the
// files' existence and the README's pointers, not the moved content (the
// content contract lives in the repointed doc tests).
const repo = join(dirname(fileURLToPath(import.meta.url)), "..")

test("WORKFLOW.md and OPS.md exist at the repo root", async () => {
  // Regression this catches: the split is never performed (or one file is
  // dropped), so the docs the README points at do not exist and every link
  // to them 404s. Falsifier: WORKFLOW.md or OPS.md absent from the repo root.
  for (const name of ["WORKFLOW.md", "OPS.md"]) {
    const path = join(repo, name)
    assert.ok(existsSync(path),
      `${name} does not exist at the repo root; the README split has not `
      + `been performed (or ${name} was not created)`)
    // A non-empty file: an empty placeholder would satisfy existsSync while
    // still leaving the reader with nothing.
    const text = await readFile(path, "utf8")
    assert.ok(text.trim().length > 0, `${name} exists but is empty`)
  }
})

test("README.md links to WORKFLOW.md and OPS.md", async () => {
  // Regression this catches: the split happens but the README keeps no
  // pointers, so readers of the entry point cannot find the workflow or ops
  // docs. Falsifier: a markdown link to WORKFLOW.md or OPS.md removed from
  // README.md.
  const readme = await readFile(join(repo, "README.md"), "utf8")
  for (const name of ["WORKFLOW.md", "OPS.md"]) {
    assert.match(readme, new RegExp(`\\]\\(${name}\\)`),
      `README.md has no markdown link to ${name}; the split leaves the `
      + `entry point without a pointer to it`)
  }
})
