import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { promisify } from "node:util"
import { parseProfiles } from "./helpers/parse-profiles.js"

// Config-level assertions for the single-gguf profile: a new omlx model entry
// for the GGUF build Qwen3.8-Flash-Next-UD-Q4_K_XL (served with max_model_len
// 262144) plus a profile that pins every agent to it. Expected values are
// literal contract values from ACCEPTANCE.md, never read back from the config.
// The AC4 render check follows the isolated-fixture pattern of
// single-h-model.test.js because bin/render-profile overwrites the ACTIVE
// rendered profile.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..")
const run = promisify(execFile)
const tempRoot = join(process.env.TMPDIR || tmpdir(), "opencode")

const GGUF = "Qwen3.8-Flash-Next-UD-Q4_K_XL"
const GGUF_REF = `omlx/${GGUF}`
const PRIMARY = "Qwen3.8-Flash-Next-oQ4h-mtp"

// Criterion 1: the entry's non-variant fields, as literals.
const GGUF_ENTRY = {
  name: "Qwen3.8 Flash Next UD Q4_K_XL (omlx)",
  limit: { context: 256000, output: 16384 },
  compatibility: { reasoningField: "reasoning_content", requireReasoning: false },
}

// Criterion 2: variant bodies, transcribed from the criterion (identical to the
// oQ4h entry's same-id bodies — the GGUF build uses the same Qwen chat template
// and the same effort vocabulary). Asserted as an id -> body map: the config's
// list order carries no meaning; the ids are checked exactly.
const GGUF_VARIANTS = {
  fast: { temperature: 0.3, chat_template_kwargs: { enable_thinking: false } },
  think: { chat_template_kwargs: { reasoning_effort: "xhigh" }, thinking_budget: 8192 },
  gate: { temperature: 0.2, chat_template_kwargs: { reasoning_effort: "xhigh" }, thinking_budget: 8192 },
  lead: { temperature: 0.4, chat_template_kwargs: { reasoning_effort: "xhigh" }, thinking_budget: 8192 },
}

// Criterion 3: single-gguf's full expected ref map (top-level model plus the 12
// agent entries, all on the GGUF model), mirroring single-h's suffixes. The
// explicit compaction override is required because opencode.json pins the
// built-in compaction agent globally to oQ4h#lead; without it, single-gguf
// sessions unload the GGUF build on every compaction.
const GGUF_REFS = {
  "(model)": GGUF_REF,
  compaction: `${GGUF_REF}#lead`,
  title: `${GGUF_REF}#fast`,
  orchestrator: `${GGUF_REF}#lead`,
  plan: `${GGUF_REF}#think`,
  critic: `${GGUF_REF}#think`,
  review: `${GGUF_REF}#think`,
  refute: `${GGUF_REF}#gate`,
  proportionality: `${GGUF_REF}#gate`,
  implement: `${GGUF_REF}#fast`,
  test: `${GGUF_REF}#fast`,
  scout: `${GGUF_REF}#fast`,
  verify: `${GGUF_REF}#fast`,
}

// Criterion 8 (profiles half): the four existing profiles' exact current refs,
// transcribed from the pre-change ground truth (profiles.yaml at 966dbb0668),
// not read from the live file.
const OQ4E = "omlx/Qwen3.8-Flash-Next-oQ4e-mtp"
const OQ4H = "omlx/Qwen3.8-Flash-Next-oQ4h-mtp"
const NEMO = "omlx/NemoChonk-Nano-95B-A7B-Preview-oQ4e-mtp"
const SPLIT_OQ8E = "omlx/Jundot/Qwen3.8-27B-oQ8e-mtp"

// single-e, single-h, and nemo are uniform: base model plus the same 12-agent
// suffix pattern (compaction lead, title/orchestrator lead-fast, etc.).
const uniformRefs = (base) => ({
  "(model)": base,
  compaction: `${base}#lead`,
  title: `${base}#fast`,
  orchestrator: `${base}#lead`,
  plan: `${base}#think`,
  critic: `${base}#think`,
  review: `${base}#think`,
  refute: `${base}#gate`,
  proportionality: `${base}#gate`,
  implement: `${base}#fast`,
  test: `${base}#fast`,
  scout: `${base}#fast`,
  verify: `${base}#fast`,
})

// split deviates: scout and verify deliberately run the 27B oQ8e build.
const SPLIT_REFS = {
  ...uniformRefs(OQ4E),
  scout: `${SPLIT_OQ8E}#fast`,
  verify: `${SPLIT_OQ8E}#fast`,
}

const EXISTING_PROFILES = {
  "single-e": uniformRefs(OQ4E),
  "single-h": uniformRefs(OQ4H),
  split: SPLIT_REFS,
  nemo: uniformRefs(NEMO),
}

const readConfig = async () =>
  JSON.parse(await readFile(join(repo, "opencode.json"), "utf8"))

const omlxModels = async () => (await readConfig()).providers.omlx.models

test("criterion 1: opencode.json registers the GGUF entry with name, limit, and compatibility, and no modelID", async () => {
  // Red while providers.omlx.models has no GGUF key (entry absent), or once
  // present if name/limit/compatibility drift from criterion 1, or if a modelID
  // key is added — the served id equals the config key, so modelID stays absent.
  const models = await omlxModels()
  const entry = models[GGUF]
  assert.ok(entry, `providers.omlx.models has no "${GGUF}" entry`)
  assert.equal(entry.name, GGUF_ENTRY.name)
  assert.deepEqual(entry.limit, GGUF_ENTRY.limit)
  assert.ok(!("modelID" in entry),
    `the "${GGUF}" entry declares a modelID key, but the served id equals the config key`)
  assert.deepEqual(entry.compatibility, GGUF_ENTRY.compatibility)
})

test("criterion 2: the GGUF variants are exactly fast/gate/lead/think with the oQ4h-effort bodies", async () => {
  // Red while the entry is absent, or if a variant body drifts: fast with a
  // reasoning effort instead of enable_thinking:false, any effort outside the
  // xhigh vocabulary, a missing temperature on gate/lead, a wrong
  // thinking_budget, or an extra/missing variant id.
  const models = await omlxModels()
  const entry = models[GGUF]
  assert.ok(entry, `providers.omlx.models has no "${GGUF}" entry`)
  assert.ok(Array.isArray(entry.variants), `the "${GGUF}" entry has no variants array`)
  const ids = entry.variants.map((v) => v.id)
  assert.deepEqual([...ids].sort(), ["fast", "gate", "lead", "think"],
    `the "${GGUF}" variants are not exactly fast, gate, lead, think`)
  const bodies = Object.fromEntries(entry.variants.map((v) => [v.id, v.body]))
  assert.deepEqual(bodies, GGUF_VARIANTS)
})

test("criterion 3: profiles.yaml defines single-gguf with the exact GGUF refs and an explicit compaction override", () => {
  // Red while profiles.yaml has no single-gguf profile, or if the explicit
  // compaction override is dropped (the profile would inherit the global
  // oQ4h#lead pin and thrash models on every compaction), or if any agent ref
  // moves off the GGUF model or off its criterion-3 variant.
  const singleGguf = parseProfiles(repo)["single-gguf"]
  assert.ok(singleGguf, "profiles.yaml has no single-gguf profile")
  assert.deepEqual(singleGguf, GGUF_REFS)
})

test("criterion 4: PROFILE=single-gguf ./bin/render-profile exits 0 and renders all refs on the GGUF model", async () => {
  // Red while profiles.yaml has no single-gguf profile (render-profile exits 1
  // on an unknown profile) or while opencode.json lacks the GGUF model or any
  // referenced variant (render-profile exits 1 on an undefined ref). Runs in an
  // isolated fixture because bin/render-profile overwrites the ACTIVE rendered
  // profile.
  const activeProfile = join(repo, "opencode.profile.local.json")
  // Gitignored, so it is absent on a fresh checkout such as CI.
  const readActiveProfile = () => readFile(activeProfile, "utf8").catch((error) => {
    if (error.code === "ENOENT") return null
    throw error
  })
  const activeProfileBefore = await readActiveProfile()
  await mkdir(tempRoot, { recursive: true })
  const fixture = await mkdtemp(join(tempRoot, "render-single-gguf-"))
  try {
    await mkdir(join(fixture, "bin"), { recursive: true })
    await Promise.all([
      copyFile(join(repo, "bin/render-profile"), join(fixture, "bin/render-profile")),
      copyFile(join(repo, "profiles.yaml"), join(fixture, "profiles.yaml")),
      copyFile(join(repo, "opencode.json"), join(fixture, "opencode.json")),
      cp(join(repo, "agents"), join(fixture, "agents"), { recursive: true }),
    ])
    await chmod(join(fixture, "bin/render-profile"), 0o755)
    // A resolved execFile promise is the exit-0 assertion; a nonzero exit rejects.
    await run("./bin/render-profile", [], {
      cwd: fixture,
      env: { ...process.env, PROFILE: "single-gguf" },
    })
    const rendered = JSON.parse(
      await readFile(join(fixture, "opencode.profile.local.json"), "utf8"),
    )
    assert.equal(rendered.model, GGUF_REF,
      "the rendered top-level model is not the GGUF model")
    const agentNames = Object.keys(rendered.agents ?? {})
    assert.ok(agentNames.length > 0, "the render declares no agents")
    for (const name of agentNames) {
      const model = rendered.agents[name].model
      assert.ok(typeof model === "string" && model.includes(GGUF),
        `rendered agents.${name}.model (${model}) does not reference ${GGUF}`)
    }
    assert.equal(await readActiveProfile(), activeProfileBefore,
      "rendering the fixture changed the active opencode.profile.local.json")
  } finally {
    await rm(fixture, { recursive: true, force: true })
  }
})

test("criterion 7: README.md and the Makefile render comment name single-gguf", async () => {
  // Red while README.md's profile list or the Makefile render target's
  // PROFILE=... comment omits single-gguf; the profile would exist but be
  // undiscoverable. Neither file is executed.
  const [readme, makefile] = await Promise.all([
    readFile(join(repo, "README.md"), "utf8"),
    readFile(join(repo, "Makefile"), "utf8"),
  ])
  assert.ok(readme.includes("single-gguf"),
    "README.md's profile list does not name single-gguf")
  const renderComment = makefile.match(/^render:.*$/m)
  assert.ok(renderComment, "Makefile has no render target")
  assert.ok(renderComment[0].includes("single-gguf"),
    "the Makefile render target's PROFILE=... comment does not name single-gguf")
})

test("criterion 8 keep: the four existing profiles keep their exact current refs", () => {
  // Red if adding single-gguf moves any agent ref in single-e, single-h, split,
  // or nemo — each profile is deep-equal to its pre-change literal snapshot.
  const profiles = parseProfiles(repo)
  for (const [name, expected] of Object.entries(EXISTING_PROFILES)) {
    assert.deepEqual(profiles[name], expected,
      `profile ${name} changed, but only the single-gguf profile may be added`)
  }
})

test("criterion 8 keep: single-h stays the default profile in the Makefile and render-profile", async () => {
  // Red if adding single-gguf flips the default: both default declarations
  // (Makefile `PROFILE ?= <name>` and bin/render-profile's `PROFILE:-<name>`)
  // must still name single-h. Both files are read as text; neither is executed.
  const [makefile, renderProfile] = await Promise.all([
    readFile(join(repo, "Makefile"), "utf8"),
    readFile(join(repo, "bin/render-profile"), "utf8"),
  ])
  const makeDefault = makefile.match(/^PROFILE\s*\??=\s*(\S+)\s*$/m)
  assert.ok(makeDefault, "Makefile has no `PROFILE ?= <name>` declaration")
  assert.equal(makeDefault[1], "single-h", "the Makefile's default profile is no longer single-h")
  const scriptDefault = renderProfile.match(/PROFILE:-([A-Za-z0-9_-]+)\}/)
  assert.ok(scriptDefault, 'bin/render-profile has no `PROFILE="${PROFILE:-<name>}"` declaration')
  assert.equal(scriptDefault[1], "single-h",
    "bin/render-profile's default profile is no longer single-h")
})

test("criterion 8 keep: the existing omlx model entries keep their exact current values", async () => {
  // Red if adding the GGUF entry mutates the primary oQ4h entry — its
  // name/limit/variants/compatibility are the criterion-2 literal baseline — or
  // moves opencode.json's top-level fallback model or the global compaction pin
  // off oQ4h: single-gguf is opt-in via the profile, not a new default.
  const config = await readConfig()
  const models = config.providers.omlx.models
  const primary = models[PRIMARY]
  assert.ok(primary, `providers.omlx.models no longer has the "${PRIMARY}" entry`)
  assert.equal(primary.name, "Qwen3.8 Flash Next oQ4h MTP (omlx)")
  assert.deepEqual(primary.limit, { context: 256000, output: 16384 })
  const bodies = Object.fromEntries((primary.variants ?? []).map((v) => [v.id, v.body]))
  assert.deepEqual(bodies, GGUF_VARIANTS,
    `providers.omlx.models["${PRIMARY}"] variants changed`)
  assert.deepEqual(primary.compatibility, {
    reasoningField: "reasoning_content",
    requireReasoning: false,
  })
  assert.equal(config.model, `omlx/${PRIMARY}`,
    "opencode.json's fallback default model is no longer oQ4h")
  assert.ok(config.agents && config.agents.compaction,
    "opencode.json declares no agents.compaction entry to pin")
  assert.equal(config.agents.compaction.model, `omlx/${PRIMARY}#lead`,
    "opencode.json's global compaction pin is no longer oQ4h#lead")
})
