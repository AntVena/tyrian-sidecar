#!/usr/bin/env bash
# Is this checkout's VERSION a new release next to BASE (a git ref, e.g. origin/main)?
#   unchanged                                 -> fine, merging won't release   (release=false)
#   above BASE's and no GitHub release v<it>  -> fine, merging releases it     (release=true)
#   anything else                             -> fails: pick the next version
# Writes release=true|false to $GITHUB_OUTPUT when it is set. Needs GH_TOKEN for the release lookup.
set -euo pipefail
base=$1
v=$(tr -d ' \n' < VERSION)
b=$(git show "$base:VERSION" | tr -d ' \n')
out=${GITHUB_OUTPUT:-/dev/null}
if [ "$v" = "$b" ]; then
  echo "::notice::VERSION is unchanged ($v): merging won't publish a release."
  echo "release=false" >> "$out"; exit 0
fi
if [ "$(printf '%s\n%s\n' "$b" "$v" | sort -V | tail -1)" != "$v" ]; then
  echo "::error::VERSION $v must be above $b, the version on $base."; exit 1
fi
if gh api "repos/$GITHUB_REPOSITORY/releases/tags/v$v" --silent 2>/dev/null; then
  echo "::error::v$v is already released: bump VERSION (and Cargo.toml, Cargo.lock) to the next one."; exit 1
fi
echo "VERSION $v is new (main has $b): merging publishes v$v."
echo "release=true" >> "$out"
