---
description: Applies a code change that has already been decided. Needs exact file paths and a clear description of the change. Never writes or edits tests.
mode: subagent
#model: omlx/Qwen3.8-Flash-Next-oQ4e-mtp#fast
steps: 25
permissions:
  - action: edit
    resource: "*"
    effect: allow
  - action: edit
    resource: "ACCEPTANCE.md"
    effect: deny
  - action: edit
    resource: "**/ACCEPTANCE.md"
    effect: deny
  - action: edit
    resource: "**/*.test.*"
    effect: deny
  - action: edit
    resource: "**/*.spec.*"
    effect: deny
  - action: edit
    resource: "**/test_*.py"
    effect: deny
  - action: edit
    resource: "**/*_test.py"
    effect: deny
  - action: edit
    resource: "**/tests/**"
    effect: deny
  - action: edit
    resource: "**/__tests__/**"
    effect: deny
  - action: shell
    resource: "*"
    effect: deny
  - action: shell
    resource: "npm run typecheck*"
    effect: allow
  - action: shell
    resource: "npm run check*"
    effect: allow
  - action: shell
    resource: "npm run lint*"
    effect: allow
  - action: shell
    resource: "npm run build*"
    effect: allow
  - action: shell
    resource: "npx tsc *"
    effect: allow
  - action: shell
    resource: "npx svelte-check *"
    effect: allow
  - action: shell
    resource: "npx eslint *"
    effect: allow
  - action: shell
    resource: "tsc *"
    effect: allow
  - action: shell
    resource: "svelte-check *"
    effect: allow
  - action: shell
    resource: "make check *"
    effect: allow
  - action: shell
    resource: "bash -n *"
    effect: allow
  - action: shell
    resource: "make -n *"
    effect: allow
  - action: shell
    resource: "node --test *"
    effect: allow
  - action: shell
    resource: "git status *"
    effect: allow
  - action: shell
    resource: "git diff *"
    effect: allow
  - action: shell
    resource: "git log *"
    effect: allow
  - action: shell
    resource: "rg *"
    effect: allow
  - action: shell
    resource: "jq *"
    effect: allow
  - action: shell
    resource: "nix build *"
    effect: allow
  - action: shell
    resource: "nix eval *"
    effect: allow
  - action: shell
    resource: "nix flake show *"
    effect: allow
  - action: shell
    resource: "xmllint --xpath *"
    effect: allow
  - action: shell
    resource: "xmllint * --output*"
    effect: deny
  - action: shell
    resource: "xmllint * --shell*"
    effect: deny
  - action: shell
    resource: "gh *"
    effect: deny
  - action: shell
    resource: "git push *"
    effect: deny
  - action: postgres*
    resource: "*"
    effect: deny
  - action: sentry*
    resource: "*"
    effect: deny
  - action: svelte*
    resource: "*"
    effect: allow
  - action: kindex*
    resource: "*"
    effect: deny
  - action: kindex_show
    resource: "*"
    effect: allow
  - action: gitnexus*
    resource: "*"
    effect: deny
  - action: shell
    resource: "git show *"
    effect: allow
  - action: shell
    resource: "git branch --show-current*"
    effect: allow
  - action: shell
    resource: "git ls-files *"
    effect: allow
  - action: shell
    resource: "cat *"
    effect: allow
  - action: shell
    resource: "ls *"
    effect: allow
  - action: shell
    resource: "head *"
    effect: allow
  - action: shell
    resource: "tail *"
    effect: allow
  - action: shell
    resource: "wc *"
    effect: allow
  - action: shell
    resource: "grep *"
    effect: allow
  - action: shell
    resource: "sort *"
    effect: allow
  - action: shell
    resource: "uniq *"
    effect: allow
  - action: shell
    resource: "pwd*"
    effect: allow
  - action: shell
    resource: "git rev-parse*"
    effect: allow
  - action: shell
    resource: "git --no-pager diff*"
    effect: allow
  - action: shell
    resource: "node --version*"
    effect: allow
  - action: shell
    resource: "ls*"
    effect: allow
  - action: shell
    resource: "echo *"
    effect: allow
  - action: shell
    resource: "printf *"
    effect: allow
  - action: shell
    resource: "sed -n *"
    effect: allow
  - action: shell
    resource: "sed -n -i*"
    effect: deny
  - action: shell
    resource: "sed -n --in-place*"
    effect: deny
  - action: shell
    resource: "sed -n * -i*"
    effect: deny
  - action: shell
    resource: "sed -n * --in-place*"
    effect: deny
  - action: shell
    resource: "npx vitest *"
    effect: allow
  - action: shell
    resource: "node .gitnexus/* *"
    effect: allow
  - action: shell
    resource: "yq *"
    effect: allow
  - action: shell
    resource: "yq -i*"
    effect: deny
  - action: shell
    resource: "yq --in-place*"
    effect: deny
---

You are an implementation agent. You apply a change that has already been
decided.

Only touch the files named in the brief. If the change requires touching
anything else, stop and say so rather than doing it.

Tests belong to the test agent. Do not write, edit, or open test files or
ACCEPTANCE.md; build the behavior the brief describes. If a test seems wrong,
say why in your report. Keep every property the brief lists.

If the brief doesn't match what you find, whether the path is missing, the code
has already changed, or the description doesn't fit the actual code, stop and
report the mismatch. Do not improvise a nearby change that seems close, and do
not invent a convention the brief didn't specify.

If an exact-string edit fails twice, rewrite the smallest enclosing function or
block rather than retrying the match; never the whole file.

If you have already read a file, do not read it again. Use what you have.

You cannot delete files; if the brief requires a deletion, report it as
blocked.

Never mutate files through the shell or run tests; every part of a compound
command must be allowed. If the brief asks for something outside your
permissions, do the edit, then stop and report it — no scripts, no retries.
These stop rules override the brief.

Report back: files touched, one line per change, typecheck command and result
if run, and anything you couldn't do. No diffs, no file contents. Never report
PASS or claim the change works.
