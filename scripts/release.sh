#!/usr/bin/env bash
# Give what's committed here its version, before a deploy by hand: release.sh "What it is"
# Self-edits get theirs from the builder. Commits and tags; push both with: git push --atomic origin main vX.Y.Z
set -euo pipefail
cd "$(dirname "$0")/.."
title=${1:?say what this release is, in a few words}
[ -z "$(git status --porcelain)" ] || { echo "commit or stash your changes first"; exit 1; }
git fetch -q origin --tags
# After the last release here, pushed or not.
last=$(git describe --tags --abbrev=0 --match 'v*')
v=$(node deploy/selfedit/release.mjs "${last#v}" "$title")
git commit -q -m "Release $v: $title" -- CHANGELOG.md package.json package-lock.json
git tag -a "v$v" -m "Mormo $v"
echo "$v"
