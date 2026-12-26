#!/usr/bin/env bash
#
# Chaox Test Runner
#
# Runs the local checks below. CONTRIBUTING.md lists the complete CI checks.
#   - Backend (.NET)
#   - Runtime (the chaox Python package, uv)
#   - The MCP tool contract and chaox mcp's contract tests (shared/mcp)
#   - Player (@chaox/player: unit tests, and its build)
#   - Frontend (Angular unit tests)
#   - Player page (sandbox: browser tests in headless Chromium; see sandbox/README.md)
#   - Shared Go packages and CloudRunner (Go), the run worker (Python)
#   - Helm chart checks (lint and template assertions), when helm is installed
#
# Packaging checks beyond these (kubeconform, compose, the e2e suites) run in
# CI; see CONTRIBUTING.md to run them locally.
#
# Usage:
#   ./test.sh          Run all tests
#   ./test.sh -v       Run with verbose output
#   ./test.sh -q       Run with minimal output (quiet mode)
#
# Exit codes:
#   0 - All tests passed
#   1 - One or more test suites failed

set -euo pipefail

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# Script directory (repo root)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Options
VERBOSE=false
QUIET=false

# Parse arguments
while [[ $# -gt 0 ]]; do
    case $1 in
        -v|--verbose)
            VERBOSE=true
            shift
            ;;
        -q|--quiet)
            QUIET=true
            shift
            ;;
        -h|--help)
            echo "Chaox Test Runner"
            echo ""
            echo "Usage: $0 [OPTIONS]"
            echo ""
            echo "Options:"
            echo "  -v, --verbose    Show full test output"
            echo "  -q, --quiet      Minimal output (only pass/fail per suite)"
            echo "  -h, --help       Show this help message"
            exit 0
            ;;
        *)
            echo "Unknown option: $1"
            exit 1
            ;;
    esac
done

# Track results
declare -a PASSED=()
declare -a FAILED=()

# Print section header
print_header() {
    if [[ "$QUIET" != "true" ]]; then
        echo ""
        echo -e "${BLUE}══════════════════════════════════════════════════════════════${NC}"
        echo -e "${BLUE}  $1${NC}"
        echo -e "${BLUE}══════════════════════════════════════════════════════════════${NC}"
    fi
}

# Print result
print_result() {
    local name=$1
    local status=$2
    if [[ "$status" == "pass" ]]; then
        echo -e "${GREEN}✓ $name${NC}"
    else
        echo -e "${RED}✗ $name${NC}"
    fi
}

# Run a test suite
run_tests() {
    local name=$1
    local dir=$2
    shift 2
    local cmd=("$@")
    
    print_header "$name"
    
    cd "$SCRIPT_DIR/$dir"
    
    local output
    local exit_code=0
    
    if [[ "$VERBOSE" == "true" ]]; then
        # Show full output
        "${cmd[@]}" || exit_code=$?
    else
        # Capture output, show on failure
        output=$("${cmd[@]}" 2>&1) || exit_code=$?
        
        if [[ $exit_code -ne 0 && "$QUIET" != "true" ]]; then
            echo "$output"
        fi
    fi
    
    if [[ $exit_code -eq 0 ]]; then
        PASSED+=("$name")
        print_result "$name" "pass"
    else
        FAILED+=("$name")
        print_result "$name" "fail"
    fi
    
    return 0  # Don't exit early, continue running other suites
}

# Main execution
echo -e "${BLUE}Chaox Test Runner${NC}"
echo -e "${BLUE}Running tests across all components...${NC}"

# Backend (.NET)
if [[ -z "${CHAOX_TEST_POSTGRES:-}" ]]; then
    echo -e "${YELLOW}The API's tests need PostgreSQL and are skipped: set CHAOX_TEST_POSTGRES (CONTRIBUTING.md)${NC}"
fi
run_tests "Backend (.NET)" "backend" dotnet test --nologo

# Runtime (the chaox Python package)
run_tests "Runtime (Python)" "runtime" uv run pytest

# The MCP tool contract (shared/mcp/tools.json), its copy in the package, and chaox mcp's contract tests
# shellcheck disable=SC2016 # the single-quoted script is expanded by bash -c
run_tests "MCP contract" "." bash -c 'uv run --locked --project shared/mcp python shared/mcp/validate.py && python3 runtime/scripts/sync-mcp.py --check && uv run --locked --project shared/mcp python shared/mcp/test/contract.py -- uv run --project "$PWD/runtime" chaox mcp'

# Player (@chaox/player): unit tests (vitest, jsdom), then dist/, which the frontend and the player page build on;
# the browser tests are `npx playwright test` there
run_tests "Player" "player" bash -c 'npm test && npm run build'

# Frontend (Angular): its Export menu bundles @chaox/player (player/dist)
run_tests "Frontend (Angular)" "spa/chaox" npm test -- --watch=false

# Player page (sandbox): vendors the runtime, builds the page and runs the browser tests. Needs
# player/ built and Playwright's Chromium (sandbox/README.md).
run_tests "Player page (sandbox)" "sandbox" bash -c 'npm run vendor && npm run build && npx playwright test'

# Shared Go packages and CloudRunner (Go), and the run worker (Python)
run_tests "Shared Go" "shared/go" go test -race ./...
if [[ -z "${CHAOX_E2E_PYTHON:-}" ]]; then
  echo "Skipping CloudRunner end-to-end tests. Set CHAOX_E2E_PYTHON to a Python with chaox and chaox_worker installed."
fi
run_tests "CloudRunner (Go)" "cloudrunner" go test -race ./...
run_tests "Run worker (Python)" "cloudrunner/worker" uv run --locked pytest
run_tests "Runtime lock" "." python3 docker/runtime/lock.py --check

# Helm chart
if command -v helm >/dev/null 2>&1; then
    # shellcheck disable=SC2016 # the single-quoted script is expanded by bash -c
    run_tests "Helm chart" "." bash -c 'for f in charts/chaox/ci/*-values.yaml; do helm lint charts/chaox --strict --values charts/chaox/ci/base.yaml --values "$f" --quiet || exit 1; done && charts/chaox/ci/template-assertions.sh'
elif [[ "$QUIET" != "true" ]]; then
    echo -e "${YELLOW}Skipping the Helm chart checks (helm not installed)${NC}"
fi

# Summary
echo ""
echo -e "${BLUE}══════════════════════════════════════════════════════════════${NC}"
echo -e "${BLUE}  Summary${NC}"
echo -e "${BLUE}══════════════════════════════════════════════════════════════${NC}"
echo ""

if [[ ${#PASSED[@]} -gt 0 ]]; then
    echo -e "${GREEN}Passed (${#PASSED[@]}):${NC}"
    for suite in "${PASSED[@]}"; do
        echo -e "  ${GREEN}✓ $suite${NC}"
    done
fi

if [[ ${#FAILED[@]} -gt 0 ]]; then
    echo ""
    echo -e "${RED}Failed (${#FAILED[@]}):${NC}"
    for suite in "${FAILED[@]}"; do
        echo -e "  ${RED}✗ $suite${NC}"
    done
    echo ""
    echo -e "${RED}Some tests failed. Run with -v for detailed output.${NC}"
    exit 1
fi

echo ""
echo -e "${GREEN}All tests passed!${NC}"
exit 0
