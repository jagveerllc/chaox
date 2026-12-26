# Chaox

[![License: AGPL-3.0-only](https://img.shields.io/badge/license-AGPL--3.0--only-blue.svg)](LICENSE)

Chaox is where people and AI agents write simulations in plain Python, run them for real, check what they did,
and share them. It is made for complex systems: agent-based models, networks and contagion, queues and other
discrete-event processes, system dynamics and ODEs, cellular automata, markets and ecosystems.

To write your own model, save the example below as `sim.py`.

A simulation is one ordinary Python file, written with numpy, scipy, pandas, networkx, SimPy or Mesa. The small
`chaox` package adds parameters, seeded randomness and channels (metrics, points, networks, grids, cards and
tables, a log) that the player draws and every run records:

```python
import numpy as np
import chaox as cx

params = cx.params(n=cx.integer(300, min=10, max=5000, help="Number of walkers"))
cx.settings(steps=500, dt=0.1)

def setup(sim):
    sim.pos = sim.rng.uniform(0, 100, (sim.params.n, 2))

def step(sim, dt):
    sim.pos = (sim.pos + sim.rng.normal(0, np.sqrt(dt), sim.pos.shape)) % 100
    cx.points("walkers", sim.pos, bounds=(0, 0, 100, 100))
    cx.metric("spread", sim.pos.std())
```

The same file runs in three places. For reproducible results, match the code, inputs, seed, package
versions and platform. See [Reproducibility](docs/runs.md#reproducibility).

- **In the browser**, live, in a sandboxed player page (Python in WebAssembly with Pyodide): sliders for the
  parameters, pause, step and reset.
- **On the server**, as a check (load, setup, one step), a quick run or a batch run of up to an hour.
  Compose uses subprocesses for trusted code. The Helm chart runs each job in its own Kubernetes pod.
- **On your machine**: `pip install chaox`, then `chaox run sim.py`.

And around it:

- An editor with draft conflict checks, version history, publication previews and private forks.
  [Public sharing](docs/features.md#sharing-and-versions) requires both public visibility and a published
  version. Visitors open the player and can inspect the published code and data files. Drafts remain in the
  workspace.
- Runs as reproducible records (code, parameters, seed, versions) with recordings the player replays, a runs list
  and [linked replays](docs/explore.md#compare-saved-runs) for comparing two to six recordings.
  Only verified server runs of a public release qualify for public replay. Browser recordings stay in the workspace.
- Exports of a run: a video (WebM or MP4), an animated GIF, its metrics as CSV or Parquet, or the whole recording
- Sweeps: one simulation over a grid or a random sample of parameters, each with several seeds, as server runs, with
  a table and charts of how the results depend on the parameters ([sweeps](docs/runs.md#sweeps)).
  A retained sweep keeps its inputs through edits. Editors can [export a private copy](docs/data-files.md#keeping-an-experiment-reproducible).
- Data files: a simulation's own CSV, JSON, text and NumPy files, versioned with its code and given to every run
  ([data files](docs/data-files.md))
- Assistants and agents over MCP: ChatGPT, Claude, Gemini, Codex, Claude Code or VS Code write, check, run and compare
  simulations in one of your workspaces or on your machine, and show each run in an inline player
  ([set up your assistant](docs/connect.md), [what it can do](docs/agents.md)). [API keys](docs/agents.md#api-keys) work for scripts too.
- Chaox AI, an optional assistant in the editor that writes and fixes simulation code, checks and runs it on the
  server (Gemini, Vertex AI, Anthropic or any OpenAI-compatible API, including local models).
  Each proposed sweep shows the run count and needs your approval, including follow-up batches.
- A Personal workspace for everyone and Teams with roles. People, plans and usage are kept in Accounts
  ([workspaces](docs/workspaces.md)).

Start with [Getting started](docs/getting-started.md); [docs/README.md](docs/README.md) lists every page.

## Run it yourself

Chaox needs a running Accounts installation for sign-in, workspaces and plans, and Docker with Compose v2.

```bash
cp .env.example .env     # fill in the addresses of Accounts and the secret of chaox-service
docker compose up --build --wait
```

The images contain the shared `@jagveer/*` and `Jagveer.Platform.*` packages, which come from a private registry until they
are published. In a fresh checkout, run `python3 -I cloudbuild/packages.py` first and set `NPMRC="$HOME/.npmrc"`. The top of
the script lists the settings it needs.

Open <http://localhost:8080>. This runs PostgreSQL, MinIO (object storage), the API, the cloudrunner (server checks and
runs) and the web app. To work on Chaox, start the whole stack with Accounts from the accounts repository, or with the
tests' stand-in for it ([Development setup](CONTRIBUTING.md#development-setup)).

> **Compose runs server code without a sandbox.** Every server run is Python that a user wrote, and Compose runs it in the
> cloudrunner's container. That is fine for yourself or a trusted team. For everyone else, use the Helm chart, which gives
> each run a Kubernetes pod of its own with no credentials and no network but the cloudrunner, under gVisor when you
> set it up. See [Executors and sandboxing](docs/self-hosting.md#executors-and-sandboxing). Browser runs are always
> sandboxed.

[Self-hosting](docs/self-hosting.md) has the Helm chart, storage, isolation, backups and upgrades, and
[Configuration](docs/configuration.md) every setting.

## Use the package on its own

```bash
python -m pip install chaox              # Python 3.11 or later
chaox guide                              # the one-page guide to writing simulations
chaox check sim.py                       # load, setup and one step: errors with line numbers
chaox run sim.py -p n=500 --steps 1000 --seed 1
chaox view .chaox/runs                   # replay local recordings in your browser
```

`chaox run` writes a recording to `./.chaox/runs/` with `run.json`, `sim.py`, `metrics.csv`, `logs.jsonl`,
`frames/` and, for runs with model calls, `llm.jsonl`. The package depends on numpy only and is Apache-2.0.
See [runtime/README.md](runtime/README.md).

## Development

[CONTRIBUTING.md](CONTRIBUTING.md#development-setup) has the development setup (the toolchain, a frontend-only
loop against Compose, every service from source), the tests and CI. The repository layout:

```text
runtime/          The chaox Python package: API, runner, recordings, CLI, guide, examples (PyPI: chaox; Apache-2.0)
player/           @chaox/player: the framework-free TypeScript player (Apache-2.0)
sandbox/          The player page: sandboxed iframe page with the player and a Pyodide worker (Apache-2.0)
backend/          .NET 10 API (Clean Architecture: Api, Application, Domain, Infrastructure, tests)
spa/chaox/        Angular 22 web app
cloudrunner/      Go service that runs checks and server runs as Kubernetes Jobs or subprocesses; worker/ is the run worker
shared/mcp/       MCP tools, schemas and fixtures shared by the local and hosted servers (Apache-2.0)
shared/go/        Shared Go packages (object storage, executors, callbacks, request signing)
docker/           Dockerfiles, the runtime image's package pins and the frontend's nginx configuration
charts/chaox/     Helm chart
docs/             User guides, architecture, contracts, configuration and self-hosting
cloudbuild/       CI, image publishing and releases on Google Cloud Build (CONTRIBUTING.md, "CI")
```

[docs/architecture.md](docs/architecture.md) explains how the parts fit together. Contributions are welcome;
see [CONTRIBUTING.md](CONTRIBUTING.md).

## Component READMEs

- [The chaox package](runtime/README.md): the Python API and the CLI
- [@chaox/player](player/README.md): the framework-free player
- [The player page](sandbox/README.md): the sandboxed page, its Pyodide worker and its host protocol
- [Cloudrunner](cloudrunner/README.md): server checks and runs, the run worker and per-run tokens
- [Backend](backend/README.md): the .NET API
- [Web app](spa/chaox/README.md): the Angular SPA
- [Shared Go packages](shared/go/README.md): object storage, executors, callbacks
- [Images](docker/README.md): Dockerfiles, targets, the runtime image's packages and the frontend's nginx

## Security

Please report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

Copyright (C) 2026 The Chaox Authors.
SPDX-License-Identifier: `AGPL-3.0-only`

Chaox is licensed under the [GNU Affero General Public License, version 3 only](LICENSE) (not "or any
later version"); see [NOTICE](NOTICE). If you run a modified version as a network service, the AGPL
requires you to offer its source code to the service's users.

Four directories are licensed under the Apache License 2.0 instead, each with its own LICENSE file: the
`chaox` Python package in [`runtime/`](runtime/LICENSE), `@chaox/player` in [`player/`](player/LICENSE), the
player page in [`sandbox/`](sandbox/LICENSE) and the MCP tool contract the package ships in
[`shared/mcp/`](shared/mcp/LICENSE).
