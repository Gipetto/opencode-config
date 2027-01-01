.PHONY: init install check nix-out update personal-skills render test test-embeddings capture-stats

PROFILE ?= single-h

# first run: verify, record store paths, link
init: check nix-out install

install:
	./install.sh

check:
	nix flake check

# Records the store path of every flake package in .nix-out/<pkg>; the bin/
# launchers read those pointers instead of building on every invocation.
# The --out-link registers each store path as a GC root under .nix-out/roots/:
# a bare pointer is just a string, and a store GC can collect the path it
# names while launchers still point at it.
nix-out:
	mkdir -p .nix-out/roots
	nix build --out-link ".nix-out/roots/advocate" --print-out-paths ".#advocate" > ".nix-out/advocate"
	nix build --out-link ".nix-out/roots/caddy" --print-out-paths ".#caddy" > ".nix-out/caddy"
	nix build --out-link ".nix-out/roots/cf" --print-out-paths ".#cf" > ".nix-out/cf"
	nix build --out-link ".nix-out/roots/gitnexus" --print-out-paths ".#gitnexus" > ".nix-out/gitnexus"
	nix build --out-link ".nix-out/roots/kin-embed" --print-out-paths ".#kin-embed" > ".nix-out/kin-embed"
	nix build --out-link ".nix-out/roots/kindex" --print-out-paths ".#kindex" > ".nix-out/kindex"
	nix build --out-link ".nix-out/roots/kindex-mcp" --print-out-paths ".#kindex-mcp" > ".nix-out/kindex-mcp"
	nix build --out-link ".nix-out/roots/meditate" --print-out-paths ".#meditate" > ".nix-out/meditate"
	nix build --out-link ".nix-out/roots/opencode" --print-out-paths ".#opencode" > ".nix-out/opencode"
	nix build --out-link ".nix-out/roots/pact" --print-out-paths ".#pact" > ".nix-out/pact"
	nix build --out-link ".nix-out/roots/signet-eval" --print-out-paths ".#signet-eval" > ".nix-out/signet-eval"
	nix build --out-link ".nix-out/roots/sim" --print-out-paths ".#sim" > ".nix-out/sim"
	nix build --out-link ".nix-out/roots/splash" --print-out-paths ".#splash" > ".nix-out/splash"

test:                      # run the repo's node:test suites
	# both flags mandatory, not tuning: without --test-force-exit the suite never
	# exits; --test-timeout bounds a hung test to 3m instead of hanging the job
	node --test --test-timeout=180000 --test-force-exit $(filter-out tests/kindex-embeddings-local.test.js,$(wildcard tests/*.test.js))

test-embeddings:            # opt in: migration-phase embedding tests on a nix-enabled machine
	KINDEX_MIGRATION_POST=1 node --test tests/kindex-embeddings-local.test.js

capture-stats:             # report observed kindex capture durations from the plugin journals
	bin/capture-stats

update:                    # after any flake/pin change: bump inputs, record store paths
	nix flake update
	$(MAKE) nix-out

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
