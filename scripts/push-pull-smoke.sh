#!/usr/bin/env bash
# chaox push and chaox pull (the runtime's command, standard library HTTP) against a running Chaox's /mcp:
#
#   CHAOX_TOKEN=chx_... scripts/push-pull-smoke.sh [http://localhost:8080]
#
# 1. Push the migration example with its data file and two more: a binary one and a text one larger than
#    get_data_file returns as text, so the pull downloads both from their signed links.
# 2. Push again: nothing changed. Change the code and a data file, push: the same simulation, updated.
# 3. Pull it into another directory: the same code and the same bytes in every data file.
# 4. Change it on the server (a push from the pulled copy), change the first copy too: its push is refused, and
#    --force replaces it. A pull into the changed copy is refused too.
#
# Runs chaox from this checkout's runtime with uv (CHAOX overrides the command). Needs uv, cmp and jq.
set -euo pipefail

base="${1:-http://localhost:8080}"
export CHAOX_URL="${base%/}"
repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
read -r -a chaox <<< "${CHAOX:-uv run --quiet --locked --project $repo/runtime chaox}"

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

step "push a new simulation with its data files"
mkdir -p "$work/a/data"
cp "$repo/runtime/examples/migration.py" "$work/a/"
cp "$repo/runtime/examples/data/cities.csv" "$work/a/data/"
head -c 70000 /dev/urandom > "$work/a/data/noise.bin"
for i in $(seq 1 4000); do printf 'row %05d,%s\n' "$i" "$(printf 'x%.0s' $(seq 1 60))"; done > "$work/a/data/big.txt"
cd "$work/a"
"${chaox[@]}" push migration.py --name "Push smoke $(date +%s)" --json > pushed.json
id="$(jq -r .simulation_id pushed.json)"
[ "$(jq -r .created pushed.json)" = true ] || fail "not created: $(cat pushed.json)"
[ "$(jq '.data.put | length' pushed.json)" = 3 ] || fail "not every data file was put: $(cat pushed.json)"
echo "simulation $id"

step "push again: unchanged, then an update"
"${chaox[@]}" push migration.py | tee out.txt
grep -q "(unchanged)" out.txt || fail "the second push changed something"
printf '\n# changed by the smoke test\n' >> migration.py
printf 'Smoketown,1,1,1000,1000\n' >> data/cities.csv
"${chaox[@]}" push migration.py | tee out.txt
grep -q "simulation $id, version 1 (updated)" out.txt || fail "not updated"
grep -q "put cities.csv; 2 unchanged" out.txt || fail "the changed data file wasn't the only one put"

step "pull it into another directory"
mkdir -p "$work/b"
cd "$work/b"
"${chaox[@]}" pull "$id" --out copy.py
cmp copy.py "$work/a/migration.py" || fail "the pulled code differs"
for f in cities.csv noise.bin big.txt; do
  cmp "data/$f" "$work/a/data/$f" || fail "the pulled $f differs"
done
"${chaox[@]}" pull "$CHAOX_URL/simulations/$id" --out copy.py | tee out.txt
grep -q "copy.py unchanged" out.txt || fail "a second pull changed the file"

step "changes on both sides"
printf '# from the copy\n' >> copy.py
"${chaox[@]}" push copy.py
cd "$work/a"
printf '# from the first\n' >> migration.py
if "${chaox[@]}" push migration.py 2> err.txt; then fail "a push over the server's change wasn't refused"; fi
grep -q "changed on" err.txt || fail "unexpected refusal: $(cat err.txt)"
"${chaox[@]}" push migration.py --force
cd "$work/b"
printf '# local edit\n' >> copy.py
if "${chaox[@]}" pull "$id" --out copy.py 2> err.txt; then fail "a pull over local changes wasn't refused"; fi
grep -q "has changes of its own" err.txt || fail "unexpected refusal: $(cat err.txt)"

printf '\nOK: chaox push and pull against %s\n' "$CHAOX_URL"
