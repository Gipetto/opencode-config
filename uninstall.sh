#!/usr/bin/env bash
# managed by opencode-config — removes the launcher links install.sh created
set -euo pipefail

SELF="${BASH_SOURCE[0]}"
while [ -L "$SELF" ]; do
  LINK="$(readlink "$SELF")"
  case "$LINK" in
    /*) SELF="$LINK" ;;
    *) SELF="$(dirname "$SELF")/$LINK" ;;
  esac
done
REPO_BIN="$(cd "$(dirname "$SELF")/bin" && pwd -P)"

BINDIR="$HOME/.local/bin"
count=0

# Match on link target, not a list of names: this also catches launchers since
# dropped from install.sh, and never touches a same-named file from elsewhere.
for link in "$BINDIR"/*; do
  [ -L "$link" ] || continue
  target_dir="$(cd "$BINDIR" && cd "$(dirname "$(readlink "$link")")" 2>/dev/null && pwd -P)" || continue
  [ "$target_dir" = "$REPO_BIN" ] || continue
  rm "$link"
  echo "removed $link"
  count=$((count + 1))
done

echo "removed $count launcher links from $BINDIR"
