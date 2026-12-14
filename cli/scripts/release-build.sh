#!/bin/bash
# release-build.sh — pack every docks-kit release file in cli/dist: the bundle
# and its source map (prepack builds them), and the npm tarball.
# Usage: bash cli/scripts/release-build.sh <version>
set -euo pipefail

if [[ "$#" -ne 1 ]]; then
  echo "usage: release-build.sh <version>" >&2
  exit 2
fi
RELEASE_VERSION="$1"
cd "$(dirname "$0")/../.."
DIST="cli/dist"

bun pm pack --destination "$DIST"

expected="$DIST/docks-kit-${RELEASE_VERSION}.tgz"
shopt -s nullglob
tarballs=("$DIST"/*.tgz)
if [[ "${#tarballs[@]}" -ne 1 || "${tarballs[0]}" != "$expected" ]]; then
  echo "::error::expected exactly one tarball at '$expected'"
  exit 1
fi

# cli/dist must hold the release files and nothing else.
release_files=(
  "docks-kit-${RELEASE_VERSION}.tgz"
  "docks-kit.js"
  "docks-kit.js.map"
)
listing="$(mktemp -d)"
trap 'rm -rf "$listing"' EXIT
printf '%s\n' "${release_files[@]}" | LC_ALL=C sort > "$listing/expected"
if ! find "$DIST" -mindepth 1 -printf '%P\n' > "$listing/found"; then
  echo "::error::could not list $DIST"
  exit 1
fi
LC_ALL=C sort -o "$listing/found" "$listing/found"
if ! diff "$listing/expected" "$listing/found"; then
  echo "::error::$DIST does not hold exactly the release files (< missing, > unexpected)"
  exit 1
fi
echo "release files in $DIST for $RELEASE_VERSION"
