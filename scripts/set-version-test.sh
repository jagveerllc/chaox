#!/usr/bin/env bash
# Checks scripts/set-version.sh on a scratch copy of the files it stamps: the
# chaox package's __version__ (PEP 440), and the version of @chaox/player and
# the player page in their package.json and package-lock.json (and the
# sandbox lock's entry for the player it links). Needs jq and node.
#
#   scripts/set-version-test.sh
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failures=0

files=(
  scripts/set-version.sh
  runtime/src/chaox/_version.py
  player/package.json player/package-lock.json
  sandbox/package.json sandbox/package-lock.json
)
for f in "${files[@]}"; do
  mkdir -p "$work/$(dirname "$f")"
  cp "$root/$f" "$work/$f"
done

check() {
  if [[ "$2" == "$3" ]]; then
    echo "ok    $1 = $3"
  else
    echo "FAIL  $1: got '$2', want '$3'"
    failures=$((failures + 1))
  fi
}

# stamp SEMVER PEP440
stamp() {
  "$work/scripts/set-version.sh" "$1" >/dev/null
  check "runtime __version__ ($1)" "$(sed -n 's/^__version__ = "\(.*\)"$/\1/p' "$work/runtime/src/chaox/_version.py")" "$2"
  for pkg in player sandbox; do
    check "$pkg/package.json ($1)" "$(jq -r .version "$work/$pkg/package.json")" "$1"
    check "$pkg/package-lock.json ($1)" "$(jq -r '[.version, .packages[""].version] | unique | join(",")' "$work/$pkg/package-lock.json")" "$1"
  done
  check "sandbox lock's ../player ($1)" "$(jq -r '.packages["../player"].version' "$work/sandbox/package-lock.json")" "$1"
}

stamp 1.2.3 1.2.3
stamp 0.4.0-rc.2 0.4.0rc2
stamp 0.0.0-main.sha-0123456 0.0.0.dev0+main.sha.123456
# Canonical PEP 440 (lowercase, no leading zeros): the wheel is named after it, so __version__ must match.
stamp 1.2.3-rc01 1.2.3rc1
stamp 1.2.3-RC.1 1.2.3rc1

# Only the version changes: every other line of the JSON files is kept.
for f in player/package.json player/package-lock.json sandbox/package.json sandbox/package-lock.json; do
  changed=$(diff "$root/$f" "$work/$f" | grep -c '^>' || true)
  expected=$(grep -c '"version": "' <(diff "$root/$f" "$work/$f" | grep '^>') || true)
  check "$f lines changed are version lines" "$changed" "$expected"
done

check "--pep440 1.2.3-beta.1" "$("$work/scripts/set-version.sh" --pep440 1.2.3-beta.1)" 1.2.3b1
check "--pep440 1.2.3-rc.1.2" "$("$work/scripts/set-version.sh" --pep440 1.2.3-rc.1.2)" 1.2.3.dev0+rc.1.2
check "--pep440 1.2.3-Alpha.7" "$("$work/scripts/set-version.sh" --pep440 1.2.3-Alpha.7)" 1.2.3a7
check "--pep440 1.2.3-beta" "$("$work/scripts/set-version.sh" --pep440 1.2.3-beta)" 1.2.3b0
check "--pep440 2.0.0-beta.2.x-y" "$("$work/scripts/set-version.sh" --pep440 2.0.0-beta.2.x-y)" 2.0.0.dev0+beta.2.x.y
check "--pep440 0.3.0-Next.1" "$("$work/scripts/set-version.sh" --pep440 0.3.0-Next.1)" 0.3.0.dev0+next.1
for version in 1.2 1.0.0--; do
  if "$work/scripts/set-version.sh" "$version" >/dev/null 2>&1; then
    echo "FAIL  $version accepted"
    failures=$((failures + 1))
  else
    echo "ok    $version refused"
  fi
done

if ((failures > 0)); then
  echo "$failures check(s) failed"
  exit 1
fi
echo "All checks passed"
