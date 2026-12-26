#!/usr/bin/env bash
# Chaox's own jobs for ci.yaml and release.yaml. A step sources this file, which sources lib.sh (what every repository
# shares), and runs a job with cb_check. Every step of a build shares /workspace, so the caches in $CB_DIR/cache serve all.
#
#   . cloudbuild/jobs.sh
#   cb_check player player
set -euo pipefail
# shellcheck source=cloudbuild/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

UV_IMAGE=ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f
MINIO_IMAGE=cgr.dev/chainguard/minio:latest@sha256:c993248207127cc1e7d551822093bfc1c23b11b23fa27dea9b97544de95571b7
GOVULNCHECK_VERSION=v1.10.0

REPORTS=/workspace/ci-reports
export UV_CACHE_DIR="$CB_DIR/cache/uv" UV_PYTHON_INSTALL_DIR="$CB_DIR/cache/python"
export npm_config_cache="$CB_DIR/cache/npm" npm_config_update_notifier=false
export CI=true
export COMPOSE_PROJECT_NAME=chaox-ci
export COMPOSE_FILE="compose.yaml:test/e2e/compose.e2e.yaml:$CB_DIR/compose.engine.yaml"

group() { echo; echo "== $*"; }

# ---------------------------------------------------------------------------------------------------
# CI (ci.yaml)
# ---------------------------------------------------------------------------------------------------

# uv for the step images that lack it. Its image has no shell, so the file is copied out.
install_uv() {
  local id
  id=$(docker create "$UV_IMAGE") || return 1
  docker cp "$id:/uv" "$CB_DIR/bin/uv" || return 1
  docker rm "$id" >/dev/null
}

# Object storage for the backend's tests, on the build's network next to cb_postgres's database.
start_minio() {
  docker run -d --name ci-minio --network cloudbuild -e MINIO_ROOT_USER=minioadmin -e MINIO_ROOT_PASSWORD=minioadmin \
    "$MINIO_IMAGE" server /data >/dev/null
}

# The runtime image's Python and packages against packages.json and the lock.
runtime_image() {
  cb_run chaox-runtime:local /opt/chaox/bin/python -I docker/runtime/check_image.py runtime/packages.json docker/runtime/requirements.txt
}

backend() {
  # No MSBuild nodes or compiler servers left holding memory while the tests run.
  export MSBUILDDISABLENODEREUSE=1 DOTNET_CLI_USE_MSBUILD_SERVER=0
  export CHAOX_TEST_POSTGRES="Host=ci-postgres;Port=5432;Username=postgres;Password=postgres"
  export CHAOX_TEST_S3="http://ci-minio:9000|minioadmin|minioadmin"
  cd backend
  dotnet restore --locked-mode -p:NuGetAudit=true -p:NuGetAuditMode=all -warnaserror:NU1903,NU1904
  dotnet build --no-restore --configuration Release
  ./scripts/check-migrations.sh --configuration Release --no-build
  dotnet build-server shutdown >/dev/null
  # Warnings and errors only from the apps the tests start: a step's output is streamed to the build's log,
  # and their console loggers wait for it (the suite ran minutes longer with every line).
  Logging__Console__LogLevel__Default=Warning \
    dotnet test --no-build --configuration Release --logger "console;verbosity=normal" \
      --logger "trx;LogFilePrefix=backend" --results-directory "$REPORTS/backend"
  cb_no_skips "$REPORTS/backend"
}

# The player's unit tests, then headless Chromium against the built bundle: every channel kind
# draws, controls work, the runtime's own recordings replay, and 250k points stay interactive.
player() {
  cd player
  npm ci --no-audit --no-fund
  npm audit --omit=dev --audit-level=high
  npm run lint
  npm run typecheck
  npm test
  npm run build
  npx playwright install --with-deps chromium
  npx playwright test
}

# The SPA bundles @chaox/player (file:../../player), so the player job comes first.
frontend() {
  cd spa/chaox
  npm ci --no-audit --no-fund
  npm audit --omit=dev --audit-level=high
  npm run format:check
  npm run lint
  npm run typecheck
  # Three test workers: the machine runs other lanes too, and each worker holds a DOM.
  VITEST_MAX_WORKERS=3 npm test -- --watch=false
  npm run build
}

# The player page: Pyodide and the wheels (the vendor script checks every file against the lock),
# the build, the MCP App page chaox mcp ships (runtime/src/chaox/mcp/player.html), then the browser
# tests: sandbox isolation, live runs, export and replay, the nginx headers, the MCP App, the
# runtime's bytecode and a warm start, and chaox view (with uv).
sandbox() {
  cd sandbox
  npm ci --no-audit --no-fund
  npm audit --omit=dev --audit-level=high
  npm run lint
  npm run typecheck
  npm run vendor
  npm run build
  npm run build:mcp-app -- --check
  npx playwright install --with-deps --only-shell chromium
  npm test
}

# Every example in CPython 3.14 with the packages.json versions, then in Pyodide; fails if an
# example behaves differently or a pinned version is off.
pyodide() {
  (cd runtime/scripts && npm ci --no-audit --no-fund)
  cd runtime
  uv run --locked python scripts/parity.py >"$CB_DIR/cpython.json"
  node scripts/pyodide-parity.mjs "$CB_DIR/cpython.json"
}

go_tests() {
  local module
  for module in shared/go cloudrunner; do
    group "$module"
    # At a lower priority: compiling with -race takes every core, and the lanes beside it time their tests.
    (cd "$module" && nice -n 10 go vet ./... && nice -n 10 go test -race ./...)
  done
}

# The run worker, and real checks and runs through the cloudrunner's process executor with the run
# worker and chaox installed as in the runtime image.
server_runs() {
  group "Runtime lock matches packages.json"
  python3 -I docker/runtime/lock.py --check
  group "Run worker"
  (cd cloudrunner/worker && uv run --locked ruff check . && uv run --locked ruff format --check . && uv run --locked pytest)
  group "End to end (cloudrunner, run worker, chaox)"
  local venv="$CB_DIR/e2e-venv"
  uv venv "$venv" --python 3.14
  uv pip install --python "$venv/bin/python" --require-hashes -r docker/runtime/requirements.txt
  uv pip install --python "$venv/bin/python" --no-deps ./runtime ./cloudrunner/worker
  # As a user other than root, which could write the read-only data files the tests check.
  (cd cloudrunner && go mod download)
  id ci >/dev/null 2>&1 || useradd --create-home --uid 1001 ci
  setpriv --reuid=1001 --regid=1001 --clear-groups \
    env HOME=/home/ci GOCACHE=/home/ci/.cache/go-build GOMODCACHE="$(go env GOMODCACHE)" \
    CHAOX_E2E_PYTHON="$venv/bin/python" \
    bash -c 'cd /workspace/cloudrunner && go test -count=1 -run E2E -v ./internal/api'
}

# Known vulnerabilities that the Go code can reach.
govulncheck() {
  go install "golang.org/x/vuln/cmd/govulncheck@${GOVULNCHECK_VERSION}"
  local module
  for module in shared/go cloudrunner; do
    group "$module"
    (cd "$module" && "$(go env GOPATH)/bin/govulncheck" ./...)
  done
}

# The oldest supported Python and the one Chaox runs (Pyodide and the server image); lint, the
# sdist and wheel, and the wheel's package data and CLI on the latter.
runtime_tests() {
  cd runtime
  group "Python 3.11"
  UV_PYTHON=3.11 uv run --locked pytest
  group "Python 3.14"
  export UV_PYTHON=3.14
  uv run --locked ruff check .
  uv run --locked ruff format --check .
  uv run --locked pytest
  rm -rf dist
  uv build
  local wheel file
  wheel=$(ls dist/chaox-*.whl)
  for file in chaox/guide.md chaox/packages.json chaox/examples/boids.py chaox/mcp/tools.json chaox/mcp/player.html; do
    grep -qF "$file" <<<"$(python3 -I -m zipfile -l "$wheel")" || { echo "$wheel has no $file"; return 1; }
  done
  uv run --isolated --no-project --with "$wheel" chaox version
  uv run --isolated --no-project --with "$wheel" chaox check examples/boids.py
  uv run --isolated --no-project --with "$wheel" python -c "import chaox._view as v; v.player_page()"
}

# shared/mcp/tools.json (C12) and its fixtures, the package's copy, and the contract tests against
# chaox mcp as users install it (the wheel with the mcp extra, over stdio). The inline player the
# package ships is checked by the sandbox job.
mcp() {
  group "The contract"
  uv run --locked --project shared/mcp python shared/mcp/validate.py
  python3 -I runtime/scripts/sync-mcp.py --check
  uv run --locked --project runtime ruff check shared/mcp
  uv run --locked --project runtime ruff format --check shared/mcp
  group "Contract tests against chaox mcp"
  local venv="$CB_DIR/mcp-venv"
  (cd runtime && uv build --wheel --out-dir "$CB_DIR/mcp-dist")
  uv venv --python 3.14 "$venv"
  uv pip install --python "$venv/bin/python" "chaox[mcp] @ file://$(ls "$CB_DIR"/mcp-dist/chaox-*.whl)"
  uv run --locked --project shared/mcp python shared/mcp/test/contract.py -- "$venv/bin/chaox" mcp
}

# The AI eval harness with its stub provider only (no model keys here).
eval_harness() {
  cd eval
  uv run --locked ruff check src tests
  uv run --locked ruff format --check src tests
  uv run --locked mypy
  uv run --locked pytest
}

# The generated pages, every relative link and anchor, the docs site's rules, and the demo seeding
# script against a stand-in API.
docs() {
  python3 -I scripts/generate-docs.py --check
  python3 -I scripts/check-docs.py
  python3 -m unittest scripts/test_seed_demos.py
}

# The compose stack with stand-ins for Accounts and the AI model (test/e2e/README.md), from the images of this build. The
# tests run on the build VM's host network, where the stack's ports are.
stack() {
  cb_compose_override -f compose.yaml -f test/e2e/compose.e2e.yaml >"$CB_DIR/compose.engine.yaml"
  docker compose up --no-build --quiet-pull --wait --wait-timeout 600
  cb_install jq
  cb_host_run "$CB_PLAYWRIGHT_IMAGE" ". cloudbuild/jobs.sh; stack_tests"
}

stack_tests() {
  scripts/compose-smoke.sh

  group "Cloudrunner smoke test (a check, a run and a cancel through its signed API)"
  docker compose exec -T cloudrunner /opt/chaox/bin/python -I - <cloudrunner/scripts/smoke.py

  # Each with a person of its own, as runs and checks are limited per person.
  group "MCP contract tests against /mcp"
  CHAOX_MCP_URL=http://localhost:8080/mcp CHAOX_MCP_TOKEN=$(test/e2e/credentials.sh key contract) \
    uv run --locked --project shared/mcp python shared/mcp/test/contract.py

  group "chaox push and pull against /mcp"
  CHAOX_TOKEN=$(test/e2e/credentials.sh key push-pull) scripts/push-pull-smoke.sh

  group "Playwright e2e"
  (cd spa/chaox && E2E_BASE_URL=http://localhost:8080 npx playwright test)

  group "Seed the demos (twice: the second run changes nothing)"
  CHAOX_TOKEN=$(test/e2e/credentials.sh token demos)
  export CHAOX_TOKEN
  local seed=(uv run --no-project --python 3.14 python -I scripts/seed-demos.py --url http://localhost:8080)
  "${seed[@]}"
  "${seed[@]}" | tee "$CB_DIR/seed.txt"
  if grep -v -e ': up to date$' -e ': left out' "$CB_DIR/seed.txt"; then
    echo "The second run changed something"
    return 1
  fi
  [[ "$(curl -fsS 'http://localhost:8080/api/simulations?limit=100' | jq '.items | length')" -ge 10 ]]
}

# The Playwright reports of every suite next to the other reports, then everything in ci-reports/.
reports() {
  local suite
  for suite in player sandbox spa/chaox; do
    [[ ! -d "$suite/playwright-report" ]] || { mkdir -p "$REPORTS/$suite" && cp -R "$suite/playwright-report" "$REPORTS/$suite/"; }
  done
  cb_upload_reports ci-reports
}

# ---------------------------------------------------------------------------------------------------
# Release (release.yaml): a tag vX.Y.Z or vX.Y.Z-<pre-release> on main
# ---------------------------------------------------------------------------------------------------

# Stamps the tag's version into every package. The chaox package's is canonical PEP 440, which its wheel is named after.
release_version() {
  local version python
  version=$(cb_release_version)
  python=$(scripts/set-version.sh --pep440 "$version")
  # A build frontend, wheel checker and runtime dependency with locked hashes: nothing is resolved at tag time. Only the
  # upload gets a registry token.
  uv venv --python 3.13 "$CB_DIR/release-tools"
  uv pip install --python "$CB_DIR/release-tools/bin/python" --require-hashes --only-binary :all: \
    -r cloudbuild/release-tools.txt
  "$CB_DIR/release-tools/bin/python" -I -c '
import sys
from packaging.version import InvalidVersion, Version
v = sys.argv[1]
try:
    canonical = str(Version(v))
except InvalidVersion:
    sys.exit(f"{v} is not a PEP 440 version")
if canonical != v:
    sys.exit(f"{v} is not canonical PEP 440 (packaging prints {canonical})")
' "$python"
  echo "$python" >"$CB_DIR/python-version"
  scripts/set-version.sh "$version"
  echo "Release ${version} (Python ${python})"
}

# The chaox Python package (runtime/), checked, to PYTHON_REPOSITORY. A pre-release other than
# alpha, beta or rc has a local version label, which package indexes refuse: built, not uploaded.
release_python() {
  local python wheel reported
  python=$(cat "$CB_DIR/python-version")
  cd runtime
  rm -rf dist
  local tools=$CB_DIR/release-tools/bin
  uv build --offline --no-build-isolation --python "$tools/python" --out-dir dist
  "$tools/twine" check --strict dist/*
  wheel="dist/chaox-${python}-py3-none-any.whl"
  [[ -f "$wheel" ]] || { ls -l dist; echo "expected $wheel"; return 1; }
  python3 -I -m zipfile -l "$wheel" >"$CB_DIR/wheel-files"
  grep -Fq "chaox/guide.md" "$CB_DIR/wheel-files"
  grep -Fq "chaox/packages.json" "$CB_DIR/wheel-files"
  uv pip install --offline --no-deps --python "$tools/python" "$wheel"
  reported=$("$tools/chaox" version | head -n1)
  [[ "$reported" == "chaox ${python}" ]] || { echo "the wheel reports '$reported'"; return 1; }
  if [[ "$python" == *+* ]]; then
    echo "$python has a local label, which package indexes refuse; not uploading"
    return 0
  fi
  [[ -n "${PYTHON_REPOSITORY:-}" ]] || { cb_log "PYTHON_REPOSITORY is not set"; return 1; }
  UV_PUBLISH_USERNAME=oauth2accesstoken UV_PUBLISH_PASSWORD="$(cb_token)" \
    uv publish --trusted-publishing never --publish-url "$PYTHON_REPOSITORY" dist/*
}

# @chaox/player (player/), checked, to PLAYER_NPM_REGISTRY, or NPM_REGISTRY while that is empty:
# pre-releases under the dist-tag next, so latest stays on a final release.
release_npm() {
  local version tag registry=${PLAYER_NPM_REGISTRY:-${NPM_REGISTRY:-}}
  version=$(cb_release_version)
  [[ -n "$registry" ]] || { cb_log "neither PLAYER_NPM_REGISTRY nor NPM_REGISTRY is set"; return 1; }
  cd player
  npm ci --no-audit --no-fund
  npm run build
  node -e 'if (require("./package.json").version !== process.argv[1]) process.exit(1)' "$version"
  npm pack
  tar -tzf ./*.tgz | tee "$CB_DIR/npm-contents.txt"
  grep -qx 'package/dist/player.js' "$CB_DIR/npm-contents.txt"
  grep -qx 'package/LICENSE' "$CB_DIR/npm-contents.txt"
  # The registry's credentials in a user config outside the checkout.
  local host=${registry#https:}
  {
    echo "@chaox:registry=${registry}"
    echo "${host}:always-auth=true"
    echo "${host}:_authToken=$(cb_token)"
  } >"$CB_DIR/npmrc"
  tag=latest
  if [[ "$version" == *-* ]]; then tag=next; fi
  npm_config_userconfig="$CB_DIR/npmrc" npm publish ./*.tgz --registry "$registry" --tag "$tag"
}
