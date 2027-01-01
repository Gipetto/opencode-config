---
name: kindex-usage
description: Use before any kindex write (add/edit/link/supersede) or when a kindex tool call fails with an argument or unknown-tool error — states the required parameter names and the search/capture rules.
---

# kindex-usage: the call contract

## Required keys per tool

| Tool | Required keys | Notes |
| --- | --- | --- |
| `edit` | `node_id` + at least one explicit field key: `append`, `title`, `content`, `add_tags`, `remove_tags`, `intent`, `expires` | There is no `action` key and no `text` key. |
| `add` | `text` (not `content`), `tags` as a comma-separated string (not a list), `node_type` | `node_type` selects the kind: concept, decision, question, checkpoint, watch, … |
| `link` | `node_a` and `node_b` (not source/target); the edge type is `relationship`, not `relation` | Passing `relation:` sets nothing — the key is ignored and the edge is saved as the default `relates_to`. |
| `supersede` | `node_id` and `new_text` (not `node`/`text`) | |
| `search` | a query | A query, not a lookup. |

## Rules

1. **`edit` has no `action` and no `text`.** Passing `action: "append"` or
   `text:` fails twice: first with a missing-key error, then with "edit
   requires at least one field". Name the field you mean — `append`, `title`,
   `content`, `add_tags`, `remove_tags`, `intent`, `expires`.
2. **A near-miss in `search` is not coverage.** If you paid for a fact by
   failing a call, and no node states that fact, capture it — do not skip the
   write because a similar-sounding node exists. The failure mode is a **fuzzy**
   match on an **adjacent** tool or an **adjacent** topic: a node about a
   neighbouring kindex tool's argument names does not cover the tool you
   actually called, and a node about a related topic does not cover the fact you
   just paid for.
3. **Absent-tool fallback.** `watch_add` and `watch_resolve` are not exposed in
   every session's kindex catalog. Create a watch with `add` and `node_type`
   "watch" (owner and `expires` accepted); resolve one with `edit` setting
   `expires` to today plus an `append` resolution note. When a kindex tool name
   errors as unknown, use the global tool search to find what this session
   actually exposes rather than retrying variants.
4. **A wrong parameter name fails silently, not loudly.** An unrecognized key
   never reaches Kindex: the call reports success and the documented default is
   used. `link` with `relation:` instead of `relationship:` saves a `relates_to`
   edge and says it linked. Check the key names above before trusting a write.
