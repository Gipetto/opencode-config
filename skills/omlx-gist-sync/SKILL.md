---
name: omlx-gist-sync
description: Refresh the published oMLX + OpenCode configuration gist (Gipetto/b3182071281c68516a17ebd64c5c19cb) from live local state. Use this skill whenever asked to update, refresh, audit, or "make sure it's up to date" the omlx config gist, after bumping oMLX or OpenCode versions, after changing ~/.omlx settings or ~/.config/opencode config in a way worth documenting, or when a gist-omlx session resumes.
---

# oMLX gist sync

One published gist, two files, rebuilt from live state each time:

- `README-omlx.md` — configuration reference: every explicit local setting, in tables by area.
- `oMLX & Opencode Findings.md` — observations, tuning results, open recommendations.

Gist: `b3182071281c68516a17ebd64c5c19cb` (public). There are no local draft files; work in `$TMPDIR/opencode/` and publish from there.

## 1. Capture live state (read-only)

| Source | Gives you |
| --- | --- |
| `~/.omlx/bin/omlx --version`, `opencode --version` | version stamp for headers and gist description |
| `~/.omlx/settings.json` | server/lifecycle, scheduling, memory-guard settings |
| `~/.omlx/model_settings.json` (`version`, `models`) | per-model settings, pins/defaults, load state |
| `~/.omlx/model_profiles.json` (`version`, `profiles`) | profiles, `expose_as_model`, api names |
| `~/.omlx/stats.json`, `~/.omlx/usage.sqlite3` | decode health (tok/s medians, MTP acceptance, cache hit) — summarize only |
| `~/.config/opencode/opencode.json` | V2 shapes: `providers` block, `permissions` array, `compaction`, agents + variants |
| `sysctl iogpu.wired_limit_mb` | Metal wired cap vs oMLX static ceiling comparison |

Fetch the previous gist as your baseline and diff target:

```
gh gist view b3182071281c68516a17ebd64c5c19cb -f README-omlx.md > "$TMPDIR/opencode/README-omlx.md"
gh gist view b3182071281c68516a17ebd64c5c19cb -f "oMLX & Opencode Findings.md" > "$TMPDIR/opencode/oMLX & Opencode Findings.md"
```

## 2. Dead-key check (do this every run)

`dflash_*` keys in `model_settings.json` are dead — oMLX stopped honoring them. The 2026-10-22 purge did not survive the 0.8.x schema rewrite; they reappear on every schema rewrite. Known dead set: `dflash_enabled` (all models), `dflash_draft_quant_enabled`, `dflash_draft_quant_weight_bits`, `dflash_draft_quant_group_size`, `dflash_verify_mode`. `mtp_adaptive_max_depth` is also no longer stored.

Decision on record: **document, don't chase.** List them in the README as dead-but-present. Do not purge them from `~/.omlx/model_settings.json` as part of a gist sync.

Also diff `model_settings.json` keys against the previous capture: a schema rewrite adds a batch of new keys (0.8.x added `hy4_engram_ssd_offload`, `activation_fp16_enabled`, `loopcd_*`, `turboquant_kv_scheme`, `qwen35_ane_prefill_*`, …). Document new ones.

## 3. Drift checks — call out each in "What changed since <prev date>"

1. **Security posture (top recommendation, re-check every run):** `auth.allow_unauthenticated_inference` combined with bind address and LAN aliases. It has flipped back to `true` on `0.0.0.0` before; say so loudly if it has.
2. **Pins/defaults:** which model is `is_pinned` / `is_default`; families that are never loaded (dead weight, report GB).
3. **Model adds/removes:** compare model list vs previous capture; note replacements (e.g. EigenLabs → Jundot forks) and installs that never served.
4. **Profile drift:** when a profile is created, verify the model defaults were not silently changed — check the profile's settings against the pre-profile capture, not just that the profile exists. Note `expose_as_model: true` profiles.
5. **OpenCode side:** V2 config shapes (`providers`, `permissions` with `{action,resource,effect}`, `compaction {auto,keep.tokens,buffer}`), agent list + model variants, deny-by-default push posture.
6. **Memory:** Metal wired cap vs oMLX static ceiling; whether the startup warning is live or inert under the guard.
7. **Decode health:** daily median tok/s, p75, MTP acceptance %, cache-hit rates. Summarize; never paste raw stats (redaction rule).

## 4. Edit the two files

- README header line must read: `Captured <today> (oMLX <ver>, OpenCode <ver>). … Supersedes the <prev date> capture.`
- Replace the `## What changed since <prev date>` section with this cycle's deltas from step 3.
- Update tables from live state — never carry forward a value you did not just read.

## 5. Publish and verify

```
gh gist edit b3182071281c68516a17ebd64c5c19cb "$TMPDIR/opencode/README-omlx.md" "$TMPDIR/opencode/oMLX & Opencode Findings.md"
gh api -X PATCH gists/b3182071281c68516a17ebd64c5c19cb -f description="oMLX + OpenCode local configuration reference and findings — captured <today> (oMLX <ver>, OpenCode <ver>)"
gh gist view b3182071281c68516a17ebd64c5c19cb --files   # confirm both files, then spot-check headers
```

The description stamp carries the capture date and versions; it must match the README header.

## Redaction rules (non-negotiable)

Omit from the gist: credentials/tokens, real internal hostnames (write "three internal hostnames, two private-LAN addresses"), raw request statistics, anything under `usage.sqlite3`. The gist is public.

## Close-out

Capture a `Gist-refresh state snapshot <date>` concept node in kindex with the version pair and the delta list (this is what the next run diffs against), and link it to the previous snapshot.
