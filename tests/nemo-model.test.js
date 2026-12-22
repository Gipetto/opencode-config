import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { parseProfiles } from "./helpers/parse-profiles.js"

// Config-level assertions for the model registry and profiles. Expected values
// are literal contract values, not read back from the config. The AC5 render
// check lives in single-h-model.test.js and uses an isolated fixture because
// bin/render-profile overwrites the ACTIVE rendered profile.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..")

const NEMO = "NemoChonk-Nano-95B-A7B-Preview-oQ4e-mtp"
const NEMO_REF = `omlx/${NEMO}`
const PRIMARY = "Qwen3.8-Flash-Next-oQ4h-mtp"

// Fixed pre-swap registry snapshot from 178c071c92. Keep these as literals:
// deriving the baseline from a Git ref makes the test depend on commit position.
const PRE_SWAP_MODELS = {
  "Qwen3.8-27B-8bit": {
    name: "Qwen 3.8 27B Q8 (omlx)",
    limit: { context: 150000, output: 16384 },
    variants: [
      { id: "fast", body: { chat_template_kwargs: { enable_thinking: false } } },
      { id: "think", body: { chat_template_kwargs: { reasoning_effort: "medium", thinking_budget: 8192 } } },
    ],
    compatibility: { reasoningField: "reasoning_content", requireReasoning: false },
  },
  "Qwen3.8-27B-MLX-6bit": {
    name: "Qwen 3.8 27B Q6 (omlx)",
    limit: { context: 150000, output: 16384 },
    variants: [
      { id: "fast", body: { chat_template_kwargs: { enable_thinking: false } } },
      { id: "think", body: { chat_template_kwargs: { reasoning_effort: "medium", thinking_budget: 8192 } } },
    ],
    compatibility: { reasoningField: "reasoning_content", requireReasoning: false },
  },
  "Qwen3.8-27B-MLX-6bit-32k": {
    name: "Qwen 3.8 27B Q6 32k context (omlx)",
    modelID: "Qwen3.8-27B-MLX-6bit-32k",
    limit: { context: 32000, output: 4096 },
  },
  "Qwen3.8-27B-MLX-4bit": {
    name: "Qwen 3.8 27B Q4 (omlx)",
    limit: { context: 150000, output: 4096 },
  },
  "Qwen3.6-35B-A3B-oQ4e-mtp": {
    name: "Qwen 3.6 35B A3B MoE MTP (omlx)",
    limit: { context: 150000, output: 4096 },
  },
  "Qwen3.6-35B-A3B-oQ4e-mtp-32k": {
    name: "Qwen 3.6 35B A3B MoE MTP 32k context (omlx)",
    modelID: "Qwen3.6-35B-A3B-oQ4e-mtp",
    limit: { context: 32000, output: 4096 },
  },
  "Qwen3.6-35B-A3B-oQ4e-mtp-64k": {
    name: "Qwen 3.6 35B A3B MoE MTP 64k context (omlx)",
    modelID: "Qwen3.6-35B-A3B-oQ4e-mtp",
    limit: { context: 64000, output: 4096 },
  },
  "Qwen4-35B-A3B-oQ4e-mtp": {
    name: "Qwen4 35B A3B MoE MTP (omlx)",
    limit: { context: 150000, output: 4096 },
  },
  "Qwen3.8-Flash-Next-oQ4e-mtp": {
    name: "Qwen3.8 Flash Next oQ4e MTP (omlx)",
    limit: { context: 256000, output: 16384 },
    variants: [
      { id: "fast", body: { temperature: 0.3, chat_template_kwargs: { enable_thinking: false } } },
      { id: "think", body: { chat_template_kwargs: { reasoning_effort: "xhigh" }, thinking_budget: 8192 } },
      { id: "gate", body: { temperature: 0.2, chat_template_kwargs: { reasoning_effort: "xhigh" }, thinking_budget: 8192 } },
      { id: "lead", body: { temperature: 0.4, chat_template_kwargs: { reasoning_effort: "xhigh" }, thinking_budget: 8192 } },
    ],
    compatibility: { reasoningField: "reasoning_content", requireReasoning: false },
  },
  "Qwen3.8-Flash-Next-oQ4h-mtp": {
    name: "Qwen3.8 Flash Next oQ4h MTP (omlx)",
    limit: { context: 256000, output: 16384 },
    variants: [
      { id: "fast", body: { temperature: 0.3, chat_template_kwargs: { enable_thinking: false } } },
      { id: "think", body: { chat_template_kwargs: { reasoning_effort: "xhigh" }, thinking_budget: 8192 } },
      { id: "gate", body: { temperature: 0.2, chat_template_kwargs: { reasoning_effort: "xhigh" }, thinking_budget: 8192 } },
      { id: "lead", body: { temperature: 0.4, chat_template_kwargs: { reasoning_effort: "xhigh" }, thinking_budget: 8192 } },
    ],
    compatibility: { reasoningField: "reasoning_content", requireReasoning: false },
  },
  "NemoChonk-Nano-95B-A7B-Preview-oQ4e-mtp": {
    name: "NemoChonk Nano 95B A7B oQ4e MTP (omlx)",
    limit: { context: 256000, output: 16384 },
    variants: [
      { id: "fast", body: { temperature: 0.3, chat_template_kwargs: { reasoning_effort: "low" } } },
      { id: "think", body: { chat_template_kwargs: { reasoning_effort: "high" }, thinking_budget: 8192 } },
      { id: "gate", body: { temperature: 0.2, chat_template_kwargs: { reasoning_effort: "high" }, thinking_budget: 8192 } },
      { id: "lead", body: { temperature: 0.4, chat_template_kwargs: { reasoning_effort: "high" }, thinking_budget: 8192 } },
    ],
    compatibility: { reasoningField: "reasoning_content", requireReasoning: false },
  },
  "mlx-community/Qwen4-35B-A3B-oQ8e-mtp": {
    name: "Qwen4 35B A3B oQ8e MTP (omlx)",
    limit: { context: 160000, output: 16384 },
    variants: [
      { id: "fast", body: { temperature: 0.3, chat_template_kwargs: { enable_thinking: false } } },
      { id: "think", body: { chat_template_kwargs: { reasoning_effort: "xhigh" }, thinking_budget: 8192 } },
      { id: "gate", body: { temperature: 0.2, chat_template_kwargs: { reasoning_effort: "xhigh" }, thinking_budget: 8192 } },
      { id: "lead", body: { temperature: 0.4, chat_template_kwargs: { reasoning_effort: "xhigh" }, thinking_budget: 8192 } },
    ],
    compatibility: { reasoningField: "reasoning_content", requireReasoning: false },
  },
}

const PRESERVED_MODEL_IDS = [
  "Qwen3.8-27B-MLX-6bit",
  "Qwen3.8-27B-MLX-6bit-32k",
  "Qwen3.8-27B-MLX-4bit",
  "Qwen3.6-35B-A3B-oQ4e-mtp",
  "Qwen3.6-35B-A3B-oQ4e-mtp-32k",
  "Qwen3.6-35B-A3B-oQ4e-mtp-64k",
  "Qwen4-35B-A3B-oQ4e-mtp",
  "Qwen3.8-Flash-Next-oQ4e-mtp",
  "Qwen3.8-Flash-Next-oQ4h-mtp",
  "NemoChonk-Nano-95B-A7B-Preview-oQ4e-mtp",
  "mlx-community/Qwen4-35B-A3B-oQ8e-mtp",
]

// AC1 + AC2, as one literal entry. Variants are asserted as an id -> body map
// (the config's list order carries no meaning; the ids are checked exactly).
// The bodies deliberately differ from the QFN entries: the NemoChonk (Mistral 5)
// chat template passes reasoning_effort through verbatim with a low/high
// vocabulary and ignores enable_thinking:false, so `fast` uses effort "low" and
// no variant uses "xhigh".
const NEMO_VARIANTS = {
  fast: {
    temperature: 0.3,
    chat_template_kwargs: { reasoning_effort: "low" },
  },
  think: {
    chat_template_kwargs: { reasoning_effort: "high" },
    thinking_budget: 8192,
  },
  gate: {
    temperature: 0.2,
    chat_template_kwargs: { reasoning_effort: "high" },
    thinking_budget: 8192,
  },
  lead: {
    temperature: 0.4,
    chat_template_kwargs: { reasoning_effort: "high" },
    thinking_budget: 8192,
  },
}

const readConfig = async () =>
  JSON.parse(await readFile(join(repo, "opencode.json"), "utf8"))

const omlxModels = async () => (await readConfig()).providers.omlx.models

// AC3: the nemo profile's full expected ref map (top-level model plus the 11
// agent entries, all on the NemoChonk model). The explicit compaction override
// is required because opencode.json pins the built-in compaction agent globally
// to oQ4h#fast; without it, nemo sessions unload NemoChonk on every compaction.
const NEMO_REFS = {
  "(model)": NEMO_REF,
  compaction: `${NEMO_REF}#fast`,
  orchestrator: `${NEMO_REF}#lead`,
  plan: `${NEMO_REF}#think`,
  critic: `${NEMO_REF}#think`,
  review: `${NEMO_REF}#think`,
  refute: `${NEMO_REF}#gate`,
  proportionality: `${NEMO_REF}#gate`,
  implement: `${NEMO_REF}#fast`,
  test: `${NEMO_REF}#fast`,
  scout: `${NEMO_REF}#fast`,
  verify: `${NEMO_REF}#fast`,
}

test("AC1: opencode.json registers the NemoChonk entry with name, limit, and compatibility, and no modelID", async () => {
  // Red while providers.omlx.models has no NemoChonk key (entry absent), or once
  // present if name/limit/compatibility drift from AC1, or if a modelID key is
  // added — the served id equals the config key, so modelID must stay absent.
  const models = await omlxModels()
  const entry = models[NEMO]
  assert.ok(entry, `providers.omlx.models has no "${NEMO}" entry`)
  assert.equal(entry.name, "NemoChonk Nano 95B A7B oQ4e MTP (omlx)")
  assert.deepEqual(entry.limit, { context: 256000, output: 16384 })
  assert.ok(!("modelID" in entry),
    "the NemoChonk entry declares a modelID key, but the served id equals the config key")
  assert.deepEqual(entry.compatibility, {
    reasoningField: "reasoning_content",
    requireReasoning: false,
  })
})

test("AC2: NemoChonk variants are exactly fast/think/gate/lead with low/high effort bodies", async () => {
  // Red while the entry is absent, or if variants are copied from the QFN
  // entries: fast with enable_thinking:false (the Mistral 5 template ignores it,
  // so thinking stays on), any "xhigh" effort (outside the template's low/high
  // vocabulary), a missing temperature, or an extra/missing variant id.
  const models = await omlxModels()
  const entry = models[NEMO]
  assert.ok(entry, `providers.omlx.models has no "${NEMO}" entry`)
  assert.ok(Array.isArray(entry.variants), "the NemoChonk entry has no variants array")
  const ids = entry.variants.map((v) => v.id)
  assert.deepEqual([...ids].sort(), ["fast", "gate", "lead", "think"],
    "the NemoChonk variants are not exactly fast, think, gate, lead")
  const bodies = Object.fromEntries(entry.variants.map((v) => [v.id, v.body]))
  assert.deepEqual(bodies, NEMO_VARIANTS)
})

test("AC3: profiles.yaml gains a nemo profile with the exact NemoChonk refs and an explicit compaction override", () => {
  // Red while profiles.yaml has no nemo profile, or if the explicit compaction
  // override is dropped (the profile would inherit the global oQ4h#fast pin and
  // thrash models on every compaction), or if any agent ref moves off NemoChonk
  // or off its AC3 variant.
  const nemo = parseProfiles(repo).nemo
  assert.ok(nemo, "profiles.yaml has no nemo profile")
  assert.deepEqual(nemo, NEMO_REFS)
})

test("AC5 keep: top-level fallback model and global compaction pin stay on oQ4h", async () => {
  // Red if adding NemoChonk moves opencode.json's top-level model or the
  // built-in compaction agent's global pin off oQ4h — nemo is opt-in via the
  // nemo profile, not a new default.
  const config = await readConfig()
  assert.equal(config.model, `omlx/${PRIMARY}`,
    "opencode.json's fallback default model is no longer oQ4h")
  assert.ok(config.agents && config.agents.compaction,
    "opencode.json declares no agents.compaction entry to pin")
  assert.equal(config.agents.compaction.model, `omlx/${PRIMARY}#fast`,
    "opencode.json's global compaction pin is no longer oQ4h#fast")
})

test("AC1-AC3: model swap registers oQ8e, removes the retired key, and preserves other entries", async () => {
  // Red if the retired key remains, the oQ8e key is absent, the key set changes,
  // or any preserved entry differs from its fixed pre-swap literal snapshot.
  const models = await omlxModels()
  const added = "Jundot/Qwen3.8-27B-oQ8e-mtp"
  assert.deepEqual(Object.keys(models).sort(), [...PRESERVED_MODEL_IDS, added].sort())
  assert.ok(!("Qwen3.8-27B-8bit" in models),
    "providers.omlx.models still contains retired entry \"Qwen3.8-27B-8bit\"")
  for (const id of PRESERVED_MODEL_IDS) {
    assert.deepEqual(models[id], PRE_SWAP_MODELS[id],
      `providers.omlx.models["${id}"] changed, but only the contracted model swap may change the registry`)
  }
  assert.deepEqual(models[added], {
    name: "Qwen 3.8 27B oQ8e MTP (omlx)",
    limit: { context: 150000, output: 16384 },
    variants: [
      { id: "fast", body: { chat_template_kwargs: { enable_thinking: false } } },
      { id: "think", body: { chat_template_kwargs: { reasoning_effort: "medium", thinking_budget: 8192 } } },
    ],
    compatibility: { reasoningField: "reasoning_content", requireReasoning: false },
  })
  assert.ok(!("modelID" in models[added]),
    "the oQ8e entry declares a modelID key, but the served id equals the config key")
})
