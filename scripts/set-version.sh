#!/usr/bin/env bash
# Stamps a release version into the packages, so every artifact of a release
# carries the same version:
#
#   scripts/set-version.sh 1.2.3            # or 1.2.3-rc.1, 0.0.0-main.sha-abc1234
#   scripts/set-version.sh --pep440 1.2.3-rc.1   # prints 1.2.3rc1 and exits
#
# Sets the chaox Python package's __version__ (runtime/src/chaox/_version.py,
# which the package reads its version from, so it is known in Pyodide too, and
# which the player page and the runtime image report), and the version of
# @chaox/player (player/) and of the player page (sandbox/) in their
# package.json and package-lock.json, including the sandbox lock's entry for
# the player it links. npm versions are the SemVer version itself; the Python
# version is canonical PEP 440 (see pep440 below): -alpha.N/-beta.N/-rc.N
# become aN/bN/rcN, and any other pre-release becomes a .dev0 version with a
# local label (images only; PyPI rejects local labels). The Helm chart gets its version from
# `helm package --version`, the images from their VERSION build argument.
#
# Needs node (for the JSON files).
set -euo pipefail

# A number without leading zeros, as PEP 440 normalizes it (007 is 7, 000 is 0).
plain_number() {
	local n=${1#"${1%%[!0]*}"}
	echo "${n:-0}"
}

# The canonical PEP 440 form (what packaging.version.Version prints, and so what the wheel is named): lowercase,
# numbers without leading zeros. alpha/a, beta/b and rc/c/pre/preview, with an optional "." and number, become
# aN, bN and rcN; any other pre-release becomes .dev0 with the pre-release as a local label.
pep440() {
	local v=$1 core pre kind label="" part
	core=${v%%-*}
	[[ "$v" == *-* ]] || { echo "$core"; return; }
	pre=$(printf '%s' "${v#*-}" | tr '[:upper:]' '[:lower:]')
	if [[ "$pre" =~ ^(alpha|a|beta|b|rc|c|preview|pre)\.?([0-9]*)$ ]]; then
		case ${BASH_REMATCH[1]} in
			alpha|a) kind=a ;;
			beta|b) kind=b ;;
			*) kind=rc ;;
		esac
		echo "${core}${kind}$(plain_number "${BASH_REMATCH[2]}")"
		return
	fi
	for part in $(printf '%s' "$pre" | tr -c 'a-z0-9' ' '); do
		[[ "$part" =~ ^[0-9]+$ ]] && part=$(plain_number "$part")
		label+="${label:+.}$part"
	done
	if [[ -z "$label" ]]; then
		echo "no PEP 440 form for $v (its pre-release has no letters or digits)" >&2
		return 1
	fi
	echo "${core}.dev0+${label}"
}

if [[ "${1:-}" == "--pep440" ]]; then
	pep440 "${2:?usage: $0 --pep440 VERSION}"
	exit 0
fi

version=${1:?usage: $0 VERSION}
semver='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'
if [[ ! "$version" =~ $semver ]]; then
	echo "not a SemVer version: $version" >&2
	exit 2
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
runtime_version="$root/runtime/src/chaox/_version.py"

py=$(pep440 "$version")
grep -q '^__version__ = "' "$runtime_version" || { echo "no __version__ line in $runtime_version" >&2; exit 1; }
tmp=$(mktemp)
awk -v v="$py" '
	/^__version__ = "/ { $0 = "__version__ = \"" v "\"" }
	{ print }
' "$runtime_version" > "$tmp"
cat "$tmp" > "$runtime_version"
rm -f "$tmp"

# package.json, and package-lock.json's own version and every entry of a
# linked package that is stamped too (sandbox's "../player"), written back as
# npm writes them (two-space indent, final newline).
node - "$version" "$root/player" "$root/sandbox" <<'EOF'
const fs = require('node:fs');
const path = require('node:path');
const [version, ...dirs] = process.argv.slice(2);
const stamped = new Set(dirs.map((d) => path.resolve(d)));
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
for (const dir of dirs) {
  const pkgFile = path.join(dir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  pkg.version = version;
  write(pkgFile, pkg);
  const lockFile = path.join(dir, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  lock.version = version;
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (key === '' || (!key.startsWith('node_modules/') && stamped.has(path.resolve(dir, key)) && entry.version)) {
      entry.version = version;
    }
  }
  write(lockFile, lock);
}
EOF

echo "runtime $py, player and sandbox $version"
