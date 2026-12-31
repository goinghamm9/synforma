#!/usr/bin/env bash
# Build a fully static export of Synforma (no API routes) into ./out.
# Usage: NEXT_PUBLIC_BASE_PATH=/synforma scripts/build-static.sh
#
# app/api and verify/ are out of the way while the build runs and come back however it ends. They are renamed, never
# copied: the stash is inside the checkout (.verify/ is ignored by git, eslint, tsc and Docker), and renameSync refuses
# to cross a filesystem where mv would start a copy that can stop halfway. So a directory is always complete, in one of
# the two places.
set -euo pipefail
cd "$(dirname "$0")/.."

rename() { node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$1" "$2"; }

for dir in app/api verify; do
  if [ ! -d "$dir" ]; then
    echo "$dir is missing. An earlier build may have been killed: look for it in .verify/static-stash.*, move it back, then run this again." >&2
    exit 1
  fi
done

mkdir -p .verify
STASH="$(mktemp -d .verify/static-stash.XXXXXX)"

put_back() { # name in the stash, original path
  [ -d "$STASH/$1" ] || return 0
  # Never over something that is there: it is either the untouched original or somebody's new work.
  if [ -e "$2" ]; then
    echo "$2 exists, so the copy moved aside stays in $STASH/$1" >&2
  else
    rename "$STASH/$1" "$2" || echo "could not move $STASH/$1 back to $2: do it by hand" >&2
  fi
}
restore() {
  put_back api app/api
  put_back verify verify
  rmdir "$STASH" 2>/dev/null || true
}
trap restore EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# Route handlers with POST cannot be statically exported; the client falls back to the heuristic planner when the API is absent.
rename app/api "$STASH/api"
# The unit specs import those handlers, and the build type-checks every .ts file it finds.
rename verify "$STASH/verify"
SYNFORMA_STATIC=1 npx next build
echo "Static export written to ./out (base path: ${NEXT_PUBLIC_BASE_PATH:-/})"
