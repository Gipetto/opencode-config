import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { promisify } from "node:util"
import { parseProfiles } from "./helpers/parse-profiles.js"

// Config-level assertions for making oQ4h the primary model: the `single` ->
// `single-e` rename with an explicit oQ4e `model:` line, the default-profile
// switch to `single-h`, and moving opencode.json's top-level fallback default
// to oQ4h. bin/render-profile owns provider/model#variant existence validation. The
// config-level tests below do not invoke it; the AC5 test uses an isolated
// temporary copy so rendering cannot overwrite the ACTIVE rendered profile.
// These tests cover the exact set of profile names, each profile's model refs
// and variant suffixes, the two default-profile declarations agreeing, the
// fallback default model, the global pin on the built-in compaction agent, and
// the other profiles' explicit compaction overrides.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..")
const run = promisify(execFile)
const tempRoot = join(process.env.TMPDIR || tmpdir(), "opencode")
const SPLIT_OQ8E = "omlx/Jundot/Qwen3.8-27B-oQ8e-mtp"
const SPLIT_OQ8E_REF = `${SPLIT_OQ8E}#fast`

const OLD = "Qwen3.8-Flash-Next-oQ3h-mtp"
const NEW = "Qwen3.8-Flash-Next-oQ4h-mtp"

// Expected single-h refs, derived from ACCEPTANCE.md criterion 3 (base model +
// the 10 agent variant suffixes), not read from profiles.yaml.
const SINGLE_H_REFS = {
  "(model)": `omlx/${NEW}`,
  orchestrator: `omlx/${NEW}#lead`,
  plan: `omlx/${NEW}#think`,
  critic: `omlx/${NEW}#think`,
  review: `omlx/${NEW}#think`,
  refute: `omlx/${NEW}#gate`,
  proportionality: `omlx/${NEW}#gate`,
  implement: `omlx/${NEW}#fast`,
  test: `omlx/${NEW}#fast`,
  scout: `omlx/${NEW}#fast`,
  verify: `omlx/${NEW}#fast`,
}

// Expected single-e refs, derived from ACCEPTANCE.md criterion 2: an explicit
// `model: omlx/Qwen3.8-Flash-Next-oQ4e-mtp`, the former `single` profile's 10
// agent refs (all oQ4e, suffixes unchanged), and an explicit oQ4e `compaction`
// override so the profile does not inherit the oQ4h global pin. Transcribed
// from that criterion and the pre-change ground truth (10 agent refs), not read
// from profiles.yaml.
//
// The agent map is deliberately NOT asserted as one whole object: opencode.json
// also declares built-ins (`explore`, `build`) that a profile may name, and
// criterion 2 does not require them. Each of the 10 required agents is asserted
// individually, plus a no-extra-keys check over the required set.
const OQ4E = "omlx/Qwen3.8-Flash-Next-oQ4e-mtp"
const SINGLE_E_AGENTS = {
  orchestrator: `${OQ4E}#lead`,
  plan: `${OQ4E}#think`,
  critic: `${OQ4E}#think`,
  review: `${OQ4E}#think`,
  refute: `${OQ4E}#gate`,
  proportionality: `${OQ4E}#gate`,
  implement: `${OQ4E}#fast`,
  test: `${OQ4E}#fast`,
  scout: `${OQ4E}#fast`,
  verify: `${OQ4E}#fast`,
}

// Expected split refs, from ACCEPTANCE.md criterion 7 plus the pre-change
// ground truth: split now states its base model and compaction explicitly so
// the oQ4h fallback change cannot silently move it off oQ4e, while its 10
// existing agent refs keep their pre-change values — including the deliberate
// 27B build assigned to scout and verify.
// split's 10 existing agent refs, from the pre-change ground truth: the
// deliberate 27B build stays assigned to scout and verify alongside oQ4e.
// Asserted separately from `(model)`/`compaction` for the same reason as
// SINGLE_E_AGENTS — built-ins are not constrained by criterion 7.
const SPLIT_AGENTS = {
  orchestrator: `${OQ4E}#lead`,
  plan: `${OQ4E}#think`,
  critic: `${OQ4E}#think`,
  review: `${OQ4E}#think`,
  refute: `${OQ4E}#gate`,
  proportionality: `${OQ4E}#gate`,
  implement: `${OQ4E}#fast`,
  test: `${OQ4E}#fast`,
  scout: SPLIT_OQ8E_REF,
  verify: SPLIT_OQ8E_REF,
}
// Expected qwen4 refs: criterion 8 says untouched, so this is the pre-change
// ground truth, including its oQ8e compaction override.
const QWEN4 = "omlx/mlx-community/Qwen4-35B-A3B-oQ8e-mtp"
const QWEN4_REFS = {
  "(model)": QWEN4,
  compaction: `${QWEN4}#fast`,
  orchestrator: `${QWEN4}#lead`,
  plan: `${QWEN4}#think`,
  critic: `${QWEN4}#think`,
  review: `${QWEN4}#think`,
  refute: `${QWEN4}#gate`,
  proportionality: `${QWEN4}#gate`,
  implement: `${QWEN4}#fast`,
  test: `${QWEN4}#fast`,
  scout: `${QWEN4}#fast`,
  verify: `${QWEN4}#fast`,
}

test("criterion 1: profiles.yaml defines exactly nemo, qwen4, single-e, single-h, split", () => {
  const profiles = parseProfiles(repo)
  assert.deepEqual(Object.keys(profiles).sort(), ["nemo", "qwen4", "single-e", "single-h", "split"])
  assert.equal(profiles.single, undefined, "a profile named `single` still exists")
})

test("criterion 2: single-e sets an explicit oQ4e model plus the former single profile's 10 agent refs, suffixes unchanged", () => {
  const singleE = parseProfiles(repo)["single-e"]
  assert.ok(singleE, "profiles.yaml has no single-e profile")
  assert.equal(singleE["(model)"], OQ4E, "single-e does not set an explicit oQ4e model")
  assert.equal(singleE.compaction, `${OQ4E}#fast`,
    "single-e does not override the global oQ4h compaction pin")
  const { "(model)": _model, compaction: _compaction, ...agents } = singleE
  assert.deepEqual(agents, SINGLE_E_AGENTS)
})

test("criterion 3: single-h refs are all oQ4h with unchanged variant suffixes", () => {
  const singleH = parseProfiles(repo)["single-h"]
  assert.ok(singleH, "profiles.yaml has no single-h profile")
  assert.deepEqual(singleH, SINGLE_H_REFS)
})

test("criterion 4: both default-profile declarations name single-h and it exists", async () => {
  // The default profile is declared twice: `PROFILE ?= <name>` in the Makefile
  // and `PROFILE="${PROFILE:-<name>}"` in bin/render-profile. If the two
  // diverge, `make render` and a direct `bin/render-profile` run silently
  // render different models. Both files are read as text; neither is executed.
  const [makefile, renderProfile] = await Promise.all([
    readFile(join(repo, "Makefile"), "utf8"),
    readFile(join(repo, "bin/render-profile"), "utf8"),
  ])
  const makeDefault = makefile.match(/^PROFILE\s*\??=\s*(\S+)\s*$/m)
  assert.ok(makeDefault, "Makefile has no `PROFILE ?= <name>` declaration")
  const scriptDefault = renderProfile.match(/PROFILE:-([A-Za-z0-9_-]+)\}/)
  assert.ok(scriptDefault, 'bin/render-profile has no `PROFILE="${PROFILE:-<name>}"` declaration')
  assert.equal(makeDefault[1], "single-h", "Makefile's default profile is not single-h")
  assert.equal(scriptDefault[1], "single-h", "bin/render-profile's default profile is not single-h")
  const profiles = parseProfiles(repo)
  assert.ok(profiles["single-h"], "the declared default profile is not defined in profiles.yaml")
})

test("criterion 5: opencode.json's top-level fallback model is oQ4h", async () => {
  // Profiles without a `model:` key (e.g. split) inherit opencode.json's
  // top-level model. If that fallback stays oQ4e, the default switch to
  // single-h does not make oQ4h primary for every render path.
  const config = JSON.parse(await readFile(join(repo, "opencode.json"), "utf8"))
  assert.equal(config.model, `omlx/${NEW}`,
    "opencode.json's fallback default model is not the primary (oQ4h) model")
})

test("criterion 6: opencode.json pins the built-in compaction agent to oQ4h#fast", async () => {
  // The compaction agent is built in and carries a GLOBAL model pin. Left on
  // oQ4e while the primary is oQ4h, every compaction event unloads oQ4h to load
  // oQ4e and the next agent turn unloads it again — oMLX is single-resident, so
  // that is load-thrash. The pin must move to the primary model.
  const config = JSON.parse(await readFile(join(repo, "opencode.json"), "utf8"))
  assert.ok(config.agents && config.agents.compaction,
    "opencode.json declares no agents.compaction entry to pin")
  assert.equal(config.agents.compaction.model, `omlx/${NEW}#fast`,
    "opencode.json's global compaction pin is not the primary (oQ4h) model")
})

test("criterion 7: split states an explicit oQ4e model and compaction, its 10 agent refs unchanged", () => {
  // split has no model of its own beyond oQ4e plus the 27B build; with the
  // top-level fallback moved to oQ4h, an unstated base model would silently
  // move split's unlisted agents onto oQ4h. It must state both explicitly.
  const split = parseProfiles(repo).split
  assert.ok(split, "profiles.yaml has no split profile")
  assert.equal(split["(model)"], OQ4E,
    "split does not pin its base model to oQ4e; it inherits the oQ4h fallback")
  assert.equal(split.compaction, `${OQ4E}#fast`,
    "split does not override the global oQ4h compaction pin")
  const { "(model)": _model, compaction: _compaction, ...agents } = split
  assert.deepEqual(agents, SPLIT_AGENTS)
})

test("criterion 8: qwen4 is untouched", () => {
  assert.deepEqual(parseProfiles(repo).qwen4, QWEN4_REFS)
})

test("keep: only single/single-e changed; no oQ4h leaks outside single-h", () => {
  const profiles = parseProfiles(repo)
  // Allowed model(s) per profile, from ACCEPTANCE.md criterion 9: split
  // deliberately assigns the 27B build to some agents alongside oQ4e.
  const others = {
    "single-e": [OQ4E],
    split: [SPLIT_OQ8E, OQ4E],
    qwen4: [QWEN4],
  }
  // The rename must not leak outside single-h: no other profile may gain a
  // reference to the h-model.
  const forbidden = [OLD, NEW]
  for (const [name, allowed] of Object.entries(others)) {
    const refs = Object.values(profiles[name] ?? {})
    assert.ok(refs.length > 0, `profile ${name} is empty`)
    for (const ref of refs) {
      for (const bad of forbidden) {
        assert.ok(!ref.includes(bad),
          `profile ${name} references ${ref}, which leaks ${bad} outside single-h`)
      }
      assert.ok(allowed.some((model) => ref.startsWith(`${model}#`) || ref === model),
        `profile ${name} references ${ref}, expected only ${allowed.join(" or ")}`)
    }
  }
})

test("AC5: PROFILE=split ./bin/render-profile renders scout and verify on the oQ8e fast variant", async () => {
  const activeProfile = join(repo, "opencode.profile.local.json")
  const activeProfileBefore = await readFile(activeProfile, "utf8")
  await mkdir(tempRoot, { recursive: true })
  const fixture = await mkdtemp(join(tempRoot, "render-profile-"))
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
      env: { ...process.env, PROFILE: "split" },
    })
    const rendered = JSON.parse(await readFile(join(fixture, "opencode.profile.local.json"), "utf8"))
    assert.equal(rendered.agents.scout.model, SPLIT_OQ8E_REF)
    assert.equal(rendered.agents.verify.model, SPLIT_OQ8E_REF)
    assert.equal(await readFile(activeProfile, "utf8"), activeProfileBefore,
      "rendering the fixture changed the active opencode.profile.local.json")
  } finally {
    await rm(fixture, { recursive: true, force: true })
  }
})
