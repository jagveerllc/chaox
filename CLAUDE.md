# CLAUDE.md

Guidance for coding agents working in this repository.

Chaox is where people and AI agents write simulations in plain Python, run them, check what they did and share them. One
Python file (`setup(sim)`, `step(sim, dt)`) runs unchanged in the browser (Pyodide, in a sandboxed player page), on the
server (CPython, a Kubernetes Job per run) and on a laptop (`pip install chaox`). Every deployment has Accounts, which
keeps people, workspaces, plans and usage. AGPL-3.0-only, except `runtime/`, `player/`, `sandbox/` and `shared/mcp/`:
Apache-2.0.

Read [docs/architecture.md](docs/architecture.md) for how the parts work together and
[docs/CONTRACTS.md](docs/CONTRACTS.md) before changing anything two parts share (C1 to C18). The rules of every app are in
the packages repository: `docs/standards.md`, `server.md` and `browser.md`.

## Layout

```text
backend/       .NET 10: Chaox.Api (endpoints, /mcp), .Application (a handler and validator per file), .Domain,
               .Infrastructure (one DbContext on PostgreSQL, storage, AI, cloudrunner client), tests
spa/chaox/     Angular 22 web app; e2e/ has the browser tests; src/app/player hosts the player page
player/        @chaox/player: draws live runs and recordings, and exports them (TypeScript, no framework)
sandbox/       The player page /player/: sandboxed iframe, Pyodide worker, vendored runtime
runtime/       The chaox Python package: API, runner, recordings, CLI, local MCP server, guide, examples (uv)
cloudrunner/   Go: starts checks and runs, hands them their input, stores recordings; worker/ is the run worker (Python)
shared/        go/ (storage, executors, signed calls) and mcp/ (the tool contract, its fixtures and tests)
docker/        The Dockerfiles of the six images (cloudbuild/images.txt lists them) and the nginx configuration
charts/chaox/  Helm chart; ci/ has value sets, each on top of base.yaml, and template-assertions.sh
test/e2e/      The stack for end-to-end tests: Compose with stand-ins for Accounts and the AI model
eval/          The AI's results on 20 tasks (uv)
docs/          User guides, imported by the product site; simulations.md and examples.md are generated
cloudbuild/    CI, images and releases on Cloud Build; jobs.sh has the jobs; lib.sh is shared, never edit it here
```

## Commands

[CONTRIBUTING.md](CONTRIBUTING.md#development-setup) has the setup, the development servers and every check.

```bash
python3 -I cloudbuild/packages.py                # first: an hour's login for the shared packages
./test.sh                                        # every suite that needs no stack
CHAOX_TEST_POSTGRES="Host=localhost;Port=5432;Username=chaox;Password=chaox" dotnet test backend/Chaox.slnx
(cd player && npm ci && npm run build)            # before the web app or the sandbox
(cd spa/chaox && npm run lint && npm run typecheck && npm test -- --watch=false && npm run build)
docker compose -f compose.yaml -f test/e2e/compose.e2e.yaml up --build --wait     # then test/e2e/README.md
backend/scripts/add-migration.sh AddSomething    # check-migrations.sh fails when one is missing
python3 scripts/generate-docs.py                 # after changing the runtime's guide, docstrings or examples
python3 scripts/check-docs.py                    # links, anchors and the product site's rules
charts/chaox/ci/template-assertions.sh           # after a chart change, with helm lint of each ci/*-values.yaml
```

## Hard rules

**Every simulation is untrusted Python.**

- In the browser it runs only in the player page, `<iframe sandbox="allow-scripts">`, never `allow-same-origin`, driven
  through `src/app/player`. The app's own policy has no WebAssembly, workers or inline scripts.
- On the server it gets no credentials, no network but the cloudrunner's worker port, and a one-time token for its own
  run. Never weaken the pods' security context, runtime class or network policy, and never let the callback secret, the
  storage keys or an AI key into a run. The `process` executor is no sandbox.
- Browsers never talk to object storage. The API streams files, or hands out links that work for 15 minutes.

**What others may see.** Only published versions of a public simulation, their files, and verified server runs made from
them while public. Drafts, uploads and sweeps stay in the workspace. Membership checks go through `ContentAccess` and
`WorkspaceAccess`, and what a person may not know about answers 404.

**Files are shared.** A data file is stored once per simulation and content. Uploads, deletes, publishing and sweep
snapshots take the simulation's data lock (`ExecuteDataLockedAsync`), and a file goes only when no version and no kept
sweep lists it. A sweep never falls back to today's files.

**Usage.** Reserve before a run or model call, settle once with what it used, and retry with the same key. The save that
ends a run fixes its usage. Nothing that is refused or fails on our side costs anything.

**Assistants.** Connected assistants and API keys have separate tool lists. A new tool, route or permission for either
needs a review. An assistant's proposal does nothing until a person approves exactly that version, input, size and number
of runs. Leave source, logs and signed links out of what a model reads unless its permission covers them.

**One runtime.** `runtime/packages.json` pins Pyodide and the packages. The player page and the runtime image use exactly
those, and CI runs every example in both. `chaox` itself depends on numpy only.

**This repository is open source.** No hosted names, domains, cloud projects, prices or secrets, and no billing or
marketing pages. An integration that isn't configured is off and never stops the start. One that is chosen without its
required settings does. Only the README's links to the running app, TRADEMARKS.md, NOTICE and `Links:Source` name the
company or its addresses.

## Conventions

- **Settings**: a typed option with a safe default, a line in `docs/configuration.md`, and the chart (`values.yaml`,
  schema, `_helpers.tpl`, an assertion). A secret also needs a key in the chart's Secret.
- **Contracts**: change both sides and `docs/CONTRACTS.md` together. The MCP tools' contract is `shared/mcp/tools.json`.
- **Migrations**: one per change, applied before the API listens. Keep IDs in date order.
- **Web app**: standalone components, signals, OnPush, the shared packages' pieces before new ones. Hide what
  `/api/config` or the plan turns off. A new page or dialog goes into `e2e/a11y.spec.ts`.
- **Chart**: a new option needs a `ci/*-values.yaml` case and assertions.
- **Docs**: plain words, `title` and `description` as front matter, no `# Title`, relative links, no raw HTML. Each
  release needs its section in CHANGELOG.md.
- **Examples**: four have guides in `scripts/demo-guides/`. After changing one of them, check the numbers in its text.
- **CI**: Cloud Build, no GitHub Actions. A check is a function in `cloudbuild/jobs.sh` run by `cb_check` in `ci.yaml`.
  Anything that calls a published port runs through `cb_host_run`.
- **Shared code** is in the shared packages' repository: design, Angular and .NET packages, and the originals of the build
  scripts, lint rules, chart templates and image digests that are copied here. Change it there. Its `CLAUDE.md` and
  `docs/standards.md` say what belongs there and how to upgrade. `python3 -I cloudbuild/packages.py` gets the packages this
  checkout locks, for an hour. Never commit an archive or a `resolved` address for `@jagveer/*`.
- **Releases**: tags `vX.Y.Z` on `main` give images, chart and packages one version.
