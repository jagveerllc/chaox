# End-to-end tests

The whole Compose stack (nginx, the API, the cloudrunner, PostgreSQL and object storage) with two stand-ins:
the shared packages' `test-accounts` in place of Accounts and its sign-in, and `ai-stub.mjs` in place of an AI model. CI runs everything here on
every push to `main` (`compose_e2e` in `cloudbuild/jobs.sh`).

From the repository root, with Docker, jq and the SPA's Node version:

```bash
export COMPOSE_PROJECT_NAME=chaox-e2e COMPOSE_FILE=compose.yaml:test/e2e/compose.e2e.yaml
(cd spa/chaox && npm ci)      # the stand-in comes with it
docker compose up --build --wait
scripts/compose-smoke.sh
(cd spa/chaox && npx playwright install chromium && E2E_BASE_URL=http://localhost:8080 npx playwright test)
docker compose down --volumes
```

The app is on http://localhost:8080. Sign in with any username: a new one makes a new person, without a password. On
other ports, set `HTTP_PORT`, `ACCOUNTS_PORT`, `POSTGRES_PORT`, `MINIO_PORT` and `MINIO_CONSOLE_PORT` for Compose.

The browser tests are in `spa/chaox/e2e`. Every test has a person of its own, so tests share no data, run at the same
time and can run again on the same stack. Two to know when you change the app: `a11y.spec.ts` scans every page (axe,
WCAG 2.2 AA), so add a new page or dialog to it, and `accounts.spec.ts` has what Accounts decides (workspaces, roles,
plans and usage).

The scripts that call the API or `/mcp` need a person too:

```bash
CHAOX_MCP_URL=http://localhost:8080/mcp CHAOX_MCP_TOKEN=$(test/e2e/credentials.sh key contract) \
  uv run --locked --project shared/mcp python shared/mcp/test/contract.py
CHAOX_TOKEN=$(test/e2e/credentials.sh key push-pull) scripts/push-pull-smoke.sh
CHAOX_TOKEN=$(test/e2e/credentials.sh token demos) python3 scripts/seed-demos.py --url http://localhost:8080
docker compose exec -T cloudrunner /opt/chaox/bin/python -I - < cloudrunner/scripts/smoke.py
```
