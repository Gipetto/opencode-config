import { execFileSync } from "node:child_process"
import { join } from "node:path"

// Parses profiles.yaml into { profileName: { agent|"(model)": ref } } using yq,
// the same tool bin/render-profile relies on. This machine's yq is the
// jq-wrapper flavor (kislyuk-style), which takes jq-style filters and has no
// -o=json; -j/--indent-output selects JSON output, matching how
// bin/render-profile invokes yq with jq filters.

export const parseProfiles = (repoDir) => {
  const out = execFileSync("yq", ["-j", ".profiles", join(repoDir, "profiles.yaml")], {
    encoding: "utf8",
  })
  const profiles = JSON.parse(out)
  const flat = {}
  for (const [name, body] of Object.entries(profiles)) {
    const refs = { ...(body.agents ?? {}) }
    if (body.model) refs["(model)"] = body.model
    flat[name] = refs
  }
  return flat
}
