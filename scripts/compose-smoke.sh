#!/usr/bin/env bash
# Smoke test of a running compose stack: health, /api/config, the web app's index, the player page's sandbox and a
# large bearer token through nginx and Kestrel. Needs curl and jq. CI runs it (cloudbuild/jobs.sh) against the stack
# it starts; the signed-in checks are in spa/chaox/e2e.
#
#   docker compose -f compose.yaml -f test/e2e/compose.e2e.yaml up --build --wait
#   scripts/compose-smoke.sh [http://localhost:8080]
set -euo pipefail

base=${1:-http://localhost:8080}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
	echo "FAIL  $1" >&2
	[[ -z "${2:-}" ]] || cat "$2" >&2
	exit 1
}

curl -fsS -o /dev/null "$base/health"
echo "ok    /health"

curl -fsS -o "$work/config.json" "$base/api/config"
jq -e '.app.name == "Chaox" and (.signIn | (.authority | length > 0) and .clientId == "chaox")
	and (.account | [.account, .billing, .usage, .upgrade] | all(startswith("http")))' "$work/config.json" >/dev/null ||
	fail "sign-in through Accounts and its links in /api/config" "$work/config.json"
echo "ok    /api/config"

curl -fsS -o "$work/index.html" "$base/"
grep -q '<app-root' "$work/index.html" || fail "the web app's index" "$work/index.html"
echo "ok    the web app's index"

curl -fsS -o "$work/licenses.txt" "$base/3rdpartylicenses.txt"
grep -q '^License: ' "$work/licenses.txt" || fail "the licenses of the web app's npm dependencies"
echo "ok    the licenses of the web app's npm dependencies"

curl -fsS -D "$work/player-headers" -o /dev/null "$base/player/"
grep -qi '^content-security-policy: sandbox allow-scripts' "$work/player-headers" ||
	fail "the player page's sandboxing policy" "$work/player-headers"
echo "ok    the player page is served with its sandboxing policy"

# The large header must reach authentication (401), not be refused by the proxy (400 or 431).
status=$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $(head -c 15000 /dev/zero | tr '\0' a)" "$base/api/workspaces")
[[ "$status" == 401 ]] || fail "expected 401 for a 15 KB invalid bearer token, got $status"
echo "ok    a 15 KB invalid bearer token reaches authentication and is refused"
