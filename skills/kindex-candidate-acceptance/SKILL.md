---
name: kindex-candidate-acceptance
description: Review staged kindex capture candidates and accept or reject them with fresh review tokens. Use when asked to go through processed chunks, triage the candidate queue, or perform candidate acceptance.
allowed-tools: Read, Bash, Glob, Grep
---

# Kindex candidate acceptance

**Arguments:** `$ARGUMENTS`

Use this when the user wants to review processed capture chunks or accept staged candidates.

## Safety

- Do not auto-accept a large queue. Review a small batch with the user.
- Use a fresh `review_token` from `kin candidate show` immediately before accept or reject.
- Never put capture content in command-line arguments; use JSON or stdin.
- kin enforces title-collision and contradiction guards. Log and skip per-candidate failures.

## Workflow

1. Summarize journal chunks with `bin/capture-stats`.
2. List a small pending batch:
   `kin candidate list --status pending --limit 20 --json --config /Users/shawn/.config/kindex/opencode.yaml`
3. For each candidate ID, inspect metadata and get a fresh token:
   `kin candidate show "$id" --json --config /Users/shawn/.config/kindex/opencode.yaml`
4. Accept with:
   `kin candidate accept "$id" --review-token "$token" --by "$BY" --method "$METHOD" --config /Users/shawn/.config/kindex/opencode.yaml`
5. Reject with:
   `kin candidate reject "$id" --review-token "$token" --by "$BY" --method "$METHOD" --code "$CODE" --config /Users/shawn/.config/kindex/opencode.yaml`
6. Report accepted, rejected, and skipped counts plus the remaining queue.

## Notes

- Pending journal chunks are not yet candidates. Staged chunks produce candidates for review.
- `bin/kindex-nightly` uses `--by nightly-cron --method batch-review`; do not use that identity for manual review.
