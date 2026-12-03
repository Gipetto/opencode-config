---
name: github-gh
description: Mechanics for working with GitHub through the gh CLI — issues, PRs, review threads, CI checks, API fallbacks, and gists. Use this skill for ANY GitHub work: viewing or commenting on issues and PRs, replying to or resolving review threads, checking CI, calling the GitHub API, or editing gists. Never webfetch api.github.com or raw.githubusercontent.com. Workflow skills (open-pr, pr-description-what-why, commit, merge) own the flows; this skill owns the correct gh calls they depend on.
---

# GitHub through gh: the mechanics

This is the mechanics layer. It says how to call gh correctly; the workflow
skills decide when. Only the patterns below are covered because each one broke
in practice or is non-obvious — everything else is ordinary `gh <subcommand> --help`.

## Tool choice (the rule that caused most of the damage)

Never `webfetch` against `api.github.com` or `raw.githubusercontent.com`. Those 404
without auth and break on pagination; the failures look like missing resources and
trigger retry loops. The equivalents:

| Need | Call |
| --- | --- |
| PR files | `gh pr view N --json files,additions,deletions` |
| PR state/branch/checks | `gh pr view N --json state,headRefName,mergeable,statusCheckRollup` |
| Raw file at ref | `gh api repos/OWNER/REPO/contents/PATH -q .content \| base64 -d` |
| Anything else REST | `gh api repos/OWNER/REPO/...` |

`webfetch` stays fine for ordinary `github.com` web pages.

## Creating PRs: ready for review by default

**HARD CONSTRAINT**: unless the current message explicitly asks for a draft,
create/open/publish/ship means ready for review. After `gh pr create`, check
`gh pr view N --json isDraft` and run `gh pr ready N` on an accidental draft.

## Review threads: re-read live before acting

Thread IDs, timestamps, and resolution state go stale between turns. Before
replying to or resolving any review thread, fetch live state and match on the
fresh IDs — never on a snapshot from earlier in the conversation:

```
gh pr view N --json reviews,reviewThreads
gh api repos/OWNER/REPO/pulls/N/comments   # inline code comments
```

## CI: inspect before reviewing or fixing

```
gh pr checks N                  # what ran, what failed
gh run view RUN_ID --log-failed # failure detail without full logs
```

Run suites locally only when a run is missing or a specific concern needs it;
CI reruns everything anyway.

## gh api discipline

- Prefer purpose-built subcommands (`gh pr view`, `gh issue comment`) over `gh api`.
- Avoid `gh api graphql` unless explicitly requested.
- List endpoints can truncate silently: add `--paginate` when the result set may
  exceed one page, and `-q` to project only the fields you need.

## Gists

`gh gist edit ID FILE...` updates content only. The description (where capture
date/version stamps live) needs the API:

```
gh api -X PATCH gists/GIST_ID -f description="new description"
```

## Keep gh commands literal

The sandbox's portable shell scanner rejects command substitution and other
dynamic execution inside commands ("cannot analyze command: dynamic-execution").
Write plain gh invocations; do not wrap them in `$(...)`, `eval`, or pipes to
shells. Long bodies (issue/PR text) go through `--body-file`, never inline
arguments.
