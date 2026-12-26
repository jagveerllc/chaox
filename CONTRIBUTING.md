# Contributing to Chaox

Thanks for your interest in Chaox. Bug reports, fixes, documentation, examples and features are all
welcome. By participating you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

## Reporting issues

- **Bugs**: open an issue with the version (`/api/config` shows it; `chaox version` for the package), how you
  run Chaox (compose, Helm, `pip install chaox`), what you did, what you expected and what happened. Logs help,
  and for a simulation that misbehaves, its code and the run's `run.json` and log.
- **Security problems**: don't open an issue; see [SECURITY.md](SECURITY.md).
- **Features**: open an issue to discuss larger changes before you build them.

## Development setup

You need the .NET 10 SDK, Node.js 22.22.3+ (22.x) or 24.15+ (24.x), [uv](https://docs.astral.sh/uv/) (it fetches Python 3.14), Go 1.27 and
Docker. Chaox needs Accounts to sign people in. There are two ways to have it:

- **With Accounts**: from a checkout of the accounts repository next to this one, `make -C ../accounts/dev up DEV_APP=chaox`.
  Its guide lists the addresses and accounts.
- **With the tests' stand-in**, which signs in any username without a password:
  `docker compose -f compose.yaml -f test/e2e/compose.e2e.yaml up --build --wait`. It also has a scripted AI model
  ([test/e2e](test/e2e/README.md)).

The shared `@jagveer/*` and `Jagveer.Platform.*` packages come from a private registry
until they are published. Run `python3 -I cloudbuild/packages.py` in a fresh checkout
and again when its npm login has expired (an hour). The top of the script lists the
settings it needs. To build the images with Compose, also set `NPMRC="$HOME/.npmrc"`.

For a frontend change, start one of these for the API and sandboxed player. Use a second
terminal at the repository root. The app imports the locally built `@chaox/player` package.

```bash
(cd player && npm ci && npm run build)
cd spa/chaox
npm ci
CHAOX_API_URL=http://localhost:8080 npm start
```

Open <http://localhost:4200>. Both proxies now point at the Compose frontend on port 8080.
Set `CHAOX_PLAYER_URL` too if you changed that port. See the [web app README](spa/chaox/README.md#run-it).

### Running services from source

Run these commands from the repository root, starting each long-running process in a separate terminal. Use
this setup with the default ports on a development machine with trusted code.

```bash
(cd player && npm ci && npm run build)
(cd sandbox && npm ci && npm run vendor && npm run build)
(cd spa/chaox && npm ci)

# PostgreSQL on 5432, MinIO on 9000 (console 9001) and the stand-in for Accounts on 8081
docker compose -f compose.yaml -f test/e2e/compose.e2e.yaml up -d --wait postgres minio minio-init accounts

# API on http://localhost:5080, Swagger UI at /swagger
dotnet run --project backend/Chaox.Api

# Sandboxed player on 17715 and its test origin on 17716
node sandbox/test/server.mjs

# App on http://localhost:4200 with /api proxied to 5080 and /player to 17715
(cd spa/chaox && CHAOX_PLAYER_URL=http://127.0.0.1:17715 npm start)
```

The API's development profile uses the stand-in, database and storage above. If you changed `POSTGRES_PORT`,
override `ConnectionStrings__Database`, for example
`Host=localhost;Port=15432;Database=chaox;Username=chaox;Password=chaox`. A different MinIO API port
also needs `Storage__S3__Endpoint`.

For checks and server runs, start the [cloudrunner](cloudrunner/README.md#development) on port 8083.
If you only need browser runs, start the API with `CloudRunner__BaseUrl=` in its environment to
disable the server controls. To work on the Python package itself, use `(cd runtime && uv run pytest)`.

### Tests

The local runner runs Angular unit tests. Run the frontend lint, typecheck and build commands below as well
for changes to the web app. CloudRunner end-to-end tests need `CHAOX_E2E_PYTHON` set to the path of a Python
interpreter with `chaox` and `chaox_worker` installed.

Before `./test.sh`, install the frontend dependencies and the sandbox's headless browser. On Linux
you may need Playwright's system dependencies too (`--with-deps`).

```bash
(cd player && npm ci && npm run build)
(cd sandbox && npm ci && npx playwright install --only-shell chromium)
(cd spa/chaox && npm ci)
./test.sh
```

The script covers the backend, runtime, MCP contract, player unit tests, frontend, sandbox, Go modules,
worker and, when Helm is installed, chart checks. It leaves out packaging and separate end-to-end suites.
For the player and app browser suites, also run `npx playwright install chromium` in each package.
Start each command below at the repository root.

| Task | Command |
|---|---|
| Backend tests | `CHAOX_TEST_POSTGRES="Host=localhost;Port=5432;Username=chaox;Password=chaox" CHAOX_TEST_S3="http://127.0.0.1:9000\|minioadmin\|minioadmin" dotnet test backend/Chaox.slnx` (the user must be allowed to create databases). Without the two addresses the API's tests are skipped |
| Add a migration | `backend/scripts/add-migration.sh AddSomething` (one per change) |
| Check for missing migrations | `backend/scripts/check-migrations.sh` |
| Frontend | `cd spa/chaox && npm run lint && npm run typecheck && npm test -- --watch=false && npm run build` (`git config core.hooksPath spa/chaox/.husky` runs the unit tests before each commit) |
| Browser tests of the whole app | `cd spa/chaox && npx playwright test` against the stack with the stand-in ([test/e2e](test/e2e/README.md)). `e2e/a11y.spec.ts` runs axe on every page in both themes: serious and critical findings fail |
| The `chaox` package | `cd runtime && uv run pytest && uv run ruff check . && uv run ruff format --check .` (every example runs in the tests) |
| Pyodide parity | `cd runtime && (cd scripts && npm ci) && uv run python scripts/parity.py > /tmp/cpython.json && node scripts/pyodide-parity.mjs /tmp/cpython.json` |
| Player | `cd player && npm run lint && npm run typecheck && npm test && npm run build && npx playwright test` |
| Player page | `cd sandbox && npm run vendor && npm run build && npm run lint && npm test` (needs `player/` built; see its README) |
| Go | `go test -race ./...` in `shared/go` and `cloudrunner`; the run worker: `cd cloudrunner/worker && uv run pytest` |
| Runtime image pins | `python3 docker/runtime/lock.py --check` (after changing `runtime/packages.json`: `python3 docker/runtime/lock.py`) |
| API smoke test | `scripts/compose-smoke.sh http://localhost:8080` (against the same stack) |
| Images | the commands in [docker/README.md](docker/README.md), or `docker compose build` for the four that Compose runs |
| Docs | `python3 scripts/generate-docs.py --check && python3 scripts/check-docs.py` |
| Compose files | `docker compose config -q` and `docker compose -f compose.yaml -f test/e2e/compose.e2e.yaml config -q` |
| Shell scripts | `shellcheck -x -P SCRIPTDIR` on each `*.sh` |
| Version stamps of a release | `scripts/set-version-test.sh` |

The chart, as CI checks it with Helm 4 (Kubeconform takes the Gateway API's `HTTPRoute` from the CRD catalog):

```bash
set -eo pipefail
base=charts/chaox/ci/base.yaml   # what every installation needs; the other files add to it
for f in charts/chaox/ci/*-values.yaml; do
  helm lint charts/chaox --strict --values "$base" --values "$f"
  helm template chaox charts/chaox --namespace chaox --values "$base" --values "$f" | kubeconform -strict -summary \
    -kubernetes-version 1.33.0 \
    -schema-location default \
    -schema-location 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/3eb90d47aba8d61919d4419dd38301536e32a94b/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json'
done
charts/chaox/ci/template-assertions.sh   # refused values, secret keys, Job isolation, RBAC, ServiceAccounts, routes
```

To try the chart on kind, build the images as `chaox-<name>:local`, load each one the chart uses (`docker save --platform linux/amd64 -o image.tar chaox-backend:local && kind
load image-archive image.tar`; `kind load docker-image` fails for multi-platform images), and install with
`global.imageRegistry=docker.io`, `image.repositoryPrefix=library` and `image.tag=local`.

## Pull requests

1. Fork and create a branch from `main`.
2. Keep the change focused. Add or update tests for behaviour you change.
3. Make sure `./test.sh` passes and, for packaging changes, the chart and compose checks above.
4. Update the docs (`docs/configuration.md` for new settings, `docs/CONTRACTS.md` for service contracts). The
   API guide is `runtime/src/chaox/guide.md` and the examples are `runtime/examples/`; `docs/simulations.md` and
   `docs/examples.md` are generated from them (`python3 scripts/generate-docs.py`, which also turns the functions'
   docstrings into the help the code editor shows), and so are the demos'
   thumbnails (`node scripts/demo-thumbnails.mjs --only boids` for example, after building the player).
   For changes to `boids.py`, `bank_queue.py`, `forest_fire.py` or `llm_town_meeting.py`, also check the numbers in
   their guides (`scripts/demo-guides/`). Pages in `docs/` are also
   published on the product site, so they use relative links, no raw HTML and only the front matter keys
   `scripts/check-docs.py` allows.
5. Open a pull request describing what changed and why. CI runs on `main` (see [CI](#ci)), so run the checks
   above that your change touches before you ask for a review.

Style: the backend follows the existing Clean Architecture layout and .NET conventions; the frontend, the
player and the player page use their ESLint (and Prettier) settings; Python is checked with `ruff`; Go code is
`gofmt`ed and vetted.

### Commit messages

We encourage, but don't require, [Conventional Commits](https://www.conventionalcommits.org/)
(`feat: ...`, `fix: ...`, `docs: ...`, `chore: ...`). A release's notes are what maintainers write in
[CHANGELOG.md](CHANGELOG.md), so say in the pull request what users, agents or self-hosters will notice.

## CI

CI runs on [Google Cloud Build](https://cloud.google.com/build), from the configs in `cloudbuild/`:

| Config | When | What |
|---|---|---|
| `ci.yaml` | every push to `main` | the checks in the table above, the images, and the smoke and browser tests of the compose stack |
| `publish.yaml` | every push to `main` | the images, tagged `sha-<commit>` and `main` |
| `release.yaml` | a tag `vX.Y.Z` or `vX.Y.Z-<pre-release>` on `main` | [the release](#releases) |

The checks are functions in `cloudbuild/jobs.sh`. `cloudbuild/lib.sh` and `publish.yaml` are copies that every app has, so
change them in the shared packages' repository. A failed check doesn't stop the others: the last step names every one that
failed. The registries, the reports bucket and the GitHub connection come from the build triggers as substitutions, and the
configs name no project. To run one yourself, in a project with Cloud Build:

```bash
gcloud builds submit --config cloudbuild/ci.yaml \
  --substitutions "_TEST_COMMIT=$(git rev-parse HEAD),REPO_NAME=chaox" .
```

## Releases

A release is a tag `vX.Y.Z` on a commit of `main` whose CI build passed, with its section in CHANGELOG.md. The build checks
all of that and refuses the tag otherwise. It publishes in this order, and nothing after a failure:

- the images of `cloudbuild/images.txt`, for `linux/amd64`,
- the Helm chart `chaox` (chart `version` and `appVersion` are the tag's),
- the `chaox` Python package from `runtime/`, at the tag's PEP 440 version (`0.3.0-rc.1` is `0.3.0rc1`). Pre-releases other
  than alpha, beta and rc are built but not uploaded, because package indexes refuse their versions,
- `@chaox/player` from `player/`,
- for a final version, the image tags `X.Y` and `latest`. A pre-release never moves them, and its player gets npm's dist-tag
  `next`.

`scripts/set-version.sh` stamps the version into `runtime/`, `player/` and `sandbox/` first, so everything reports it. Images
of a push to `main` report `0.0.0-main.sha-<commit>`. Versions follow [Semantic Versioning](https://semver.org/).

## License

By contributing, you agree that your contributions are licensed under the [AGPL-3.0-only](LICENSE), the license of this
project (see [NOTICE](NOTICE)). Contributions to `runtime/`, `player/`, `sandbox/` and `shared/mcp/` are licensed under the
[Apache License 2.0](runtime/LICENSE), as those directories are.
