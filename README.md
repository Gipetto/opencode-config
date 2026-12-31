# OpenCode setup

A local-first OpenCode configuration. All models run on omlx, a local MLX
inference server (`http://127.0.0.1:8000/v1`); no cloud model providers are
in active use. The setup drives a multi-agent workflow: an orchestrator
delegates to planning, test, implementation, verification, proportionality,
review, critic, and refute agents, and the user ratifies acceptance criteria
for critical work and approves anything destructive.

Every agent runs the same model, so agents share blind spots. Independence
comes only from what each agent may see: tests are written from the acceptance
criteria before the implementation exists, the implementer never sees the
tests, and reviewers get the artifact and contract but not the reasoning behind
it. Reports and PRs say so instead of claiming independent verification.

## Models

The `omlx` provider (OpenAI-compatible, local) defines the Qwen 3.8
Flash-Next models (oQ4e and oQ4h, 256k context), the Qwen 3.6 35B A3B MoE
(oQ4e, 150k context with 32k/64k variants), the Jundot Qwen 3.8 27B oQ8e MTP
(150k context), and NemoChonk Nano 95B A7B Preview. The primary model is
`omlx/Qwen3.8-Flash-Next-oQ4h-mtp`; `single-h` and `single-e` are single-model
profiles for oQ4h and oQ4e, `single-gguf` is the GGUF/Splash single-model
profile for the same model, `nemo` is a single-model profile for NemoChonk,
and `split` uses oQ4e for most agents with the 27B oQ8e for scout/verify.
`opencode.json`'s top-level `model` is the fallback used when a profile sets
no `model:` key. `default_agent` is `orchestrator` and `subagent_depth` is 1,
so subagents do not spawn further subagents.
`compaction.background` is off: OpenCode would otherwise write the summary while
the agent is still working, and a second concurrent request turns off oMLX's
speculative decoding.

`profiles.yaml` maps agents to models per profile. `PROFILE=split make render`
writes the gitignored `opencode.profile.local.json` and reloads the server;
`bin/opencoded` points `OPENCODE_CONFIG` at that file. Agent frontmatter is
applied after it, so a `model:` line there wins over the profile; the agent
files keep theirs commented out. Without the rendered file, every agent runs
the default `model` with no variant, so render `single-h` at minimum. A profile can also
set the default `model` and built-in agents such as `compaction`; `nemo`
moves all of them to NemoChonk Nano 95B.

## Repo

This directory is a git repository (Gipetto/opencode-config). Changes are
committed deliberately, not automatically.

## Docs

- [WORKFLOW.md](WORKFLOW.md) — how the agents and the workflow operate: agent
  roster, workflow, MCP servers, plugins, permissions, skills, AGENTS.md.
- [OPS.md](OPS.md) — operations and maintenance: vendored tooling, server and
  proxy, Makefile, local embeddings.
