.PHONY: init install check update personal-skills render test test-embeddings capture-stats

PROFILE ?= single-h

# first run: verify, install the profile bundle, link
init: check install

# `nix profile add .#env` installs every program the bin/ launchers exec from
# ~/.nix-profile/bin. Re-running it for an already-added flake element only
# warns "already added" and keeps the old store path, so the upgrade is what
# refreshes an existing entry after a flake or pin change; it is a no-op
# otherwise. The regex targets this flake's env element identifier
# (git+file:<repo>#env) so no other profile package is touched.
install:
	nix profile add .#env
	nix profile upgrade --regex '.*#env'
	./install.sh

check:
	nix flake check

test:                      # run the repo's node:test suites
	# both flags mandatory, not tuning: without --test-force-exit the suite never
	# exits; --test-timeout bounds a hung test to 3m instead of hanging the job
	node --test --test-timeout=180000 --test-force-exit $(filter-out tests/kindex-embeddings-local.test.js,$(wildcard tests/*.test.js))

test-embeddings:            # opt in: migration-phase embedding tests on a nix-enabled machine
	KINDEX_MIGRATION_POST=1 node --test tests/kindex-embeddings-local.test.js

capture-stats:             # report observed kindex capture durations from the plugin journals
	bin/capture-stats

update:                    # after any flake/pin change: bump inputs, reinstall the profile
	nix flake update
	$(MAKE) install

personal-skills:           # link private skill dirs listed in personal-skills.local
	@test -f personal-skills.local || { echo "personal-skills.local not found: list one absolute skill directory per line"; exit 1; }
	@grep -v '^[[:space:]]*\(#\|$$\)' personal-skills.local | while read -r src; do \
	  src="$${src/#\~/$$HOME}"; name="$$(basename "$$src")"; dest="skills/$$name"; \
	  if [ ! -f "$$src/SKILL.md" ]; then echo "skip $$src: no SKILL.md"; continue; fi; \
	  if [ -e "$$dest" ] && [ ! -L "$$dest" ]; then echo "skip $$dest: exists and is not a link"; continue; fi; \
	  ln -sfn "$$src" "$$dest" && echo "$$dest -> $$src"; \
	done

render:                    # write opencode.profile.local.json from profiles.yaml (PROFILE=single-e|single-h|single-gguf|split|nemo), reload the server
	PROFILE=$(PROFILE) ./bin/render-profile
	-./bin/oc reload
