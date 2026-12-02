---
name: deps-refresh
description: Dependency refresh and Dependabot triage for npm projects. Use this skill when updating npm dependencies, triaging failing Dependabot jobs or grouped PRs, acting on a Dependabot security alert, running npm audit or npm outdated, or deciding whether a dependency range may be widened.
---

# deps-refresh: npm dependency work without re-deriving the setup

This skill owns the procedure. Per-repo facts — node version wrappers, pinned
ranges, lockfile layout, known-waiting advisories — live in the repo itself
(AGENTS.md, a dependency-notes file) or in kindex watches. Read those first;
never assume a repo has no constraints, and never copy one repo's constraints
into another.

## Before any npm command

1. Check the repo's AGENTS.md / notes for required wrappers and pinned ranges.
   A version-manager mismatch (shell node vs repo node) fails with EBADENGINE;
   the fix is the repo's documented wrapper, not a node upgrade.
2. Confirm the lockfile layout before trusting any tooling that reads it: NPM
   workspaces use a single root lockfile, and per-workspace lockfiles should not
   exist.
3. Run `npm outdated` and `npm audit` live. Never work from a remembered state.

## Refresh procedure

1. Branch from origin/main; never commit dependency bumps to main directly.
2. `npm update`, then `npm install --package-lock-only` if ranges moved without
   a full install.
3. Done checks, run as commands not eyeballs:
   - `npm ls <pinned-dep> --all` — exactly one version, matching the repo's pin.
   - For a security alert: `npm ls <advisory-dep> --all` — no version inside the
     vulnerable range remains.
   - `npm audit` — report the actual remaining count.
4. Report which updates were taken and which were declined, with the reason.

## Dependabot triage

When grouped PRs stop appearing, the grouping is usually NOT the cause. One dead
ecosystem job (a `directory:` entry pointing at a lockfile that no longer exists,
bad credentials) masks the healthy ones. Check each job separately before
touching `groups:`:

```
gh api repos/OWNER/REPO/contents/.github/dependabot.yml -q .content | base64 -d
gh api "repos/OWNER/REPO/check-suites?app_id=4939" \
  -q '.check_suites[] | [.head_branch.name, .status, .conclusion] | @tsv'   # 4939 = Dependabot app
```

Dependabot's runs are check suites, not workflow runs — `gh run list` shows
nothing for them.

## Range and fix policy

- Semver-majors ignored by Dependabot config are ignored on purpose: a major
  bump is a manual, deliberate change after reading the changelog, never an
  automated follow-up.
- Widen a pinned range only when the repo's notes say why the pin existed is
  resolved. Absent that note, the pin stands.
- A security alert on a transitive dep: find the direct parent with
  `npm ls <dep>`, update the parent, verify with the done check above.
- When `npm audit fix` wants to downgrade a top-level package to dodge an
  advisory, that is npm's resolution, not a decision: stop and report it.
- An advisory with no patched release upstream is waiting, not fixable. Record
  it in the repo's notes or a kindex watch with the resolution trigger, and
  report it as expected in later audits instead of re-investigating.
