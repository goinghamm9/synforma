#!/usr/bin/env bash
# Build a fully static export of Synforma (no API routes) into ./out.
# Usage: NEXT_PUBLIC_BASE_PATH=/synforma scripts/build-static.sh
set -euo pipefail
cd "$(dirname "$0")/.."
STASH="$(mktemp -d)"
restore() {
  if [ -d "$STASH/api" ]; then rm -rf app/api; mv "$STASH/api" app/api; fi
  if [ -d "$STASH/verify" ]; then rm -rf verify; mv "$STASH/verify" verify; fi
}
trap restore EXIT
# Route handlers with POST cannot be statically exported; the client falls back to the heuristic planner when the API is absent.
mv app/api "$STASH/api"
# The unit specs import those handlers, and the build type-checks every .ts file it finds.
mv verify "$STASH/verify"
SYNFORMA_STATIC=1 npx next build
echo "Static export written to ./out (base path: ${NEXT_PUBLIC_BASE_PATH:-/})"
