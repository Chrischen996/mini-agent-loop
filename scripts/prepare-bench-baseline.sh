#!/usr/bin/env bash
# Materialize the "before" tree used by the tool benchmarks.
#
# bench-agent-tools.ts and compare-search.mts compare the working tree against
# a second copy of the source. That copy is not committed (it is a full snapshot
# of a past commit), so it has to be produced on demand. Without this step both
# scripts fail on a fresh clone with an unhelpful module-not-found error.
#
#   scripts/prepare-bench-baseline.sh [ref]
#
# Defaults to HEAD. The directory is ignored by git; delete it freely.
set -euo pipefail

ref="${1:-HEAD}"
repo_root="$(git rev-parse --show-toplevel)"
target="$repo_root/.bench-head"

cd "$repo_root"

if ! git rev-parse --verify --quiet "$ref^{commit}" >/dev/null; then
  echo "prepare-bench-baseline: no such commit: $ref" >&2
  exit 1
fi

echo "prepare-bench-baseline: extracting $ref into .bench-head"
rm -rf "$target"
mkdir -p "$target"
git archive "$ref" | tar -x -C "$target"

# The extracted copy has no node_modules of its own. Linking the working tree's
# install keeps the benchmark measuring this project's dependencies rather than
# failing on module resolution.
if [ -d "$repo_root/node_modules" ] && [ ! -e "$target/node_modules" ]; then
  ln -s "$repo_root/node_modules" "$target/node_modules"
fi

echo "prepare-bench-baseline: done ($(git rev-parse --short "$ref"))"
echo "  npm run bench:tools                       # compare against it"
echo "  npx tsx scripts/compare-search.mts        # search output equivalence"
