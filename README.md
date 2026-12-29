# Chaox

[![License: AGPL-3.0-only](https://img.shields.io/badge/license-AGPL--3.0--only-blue.svg)](LICENSE)

Chaox is where people and AI agents write **simulations in plain Python**, run them, check what they did and share them. It is made
for complex systems: crowds, epidemics, queues, networks, markets, ecosystems.

**[Try a simulation](https://app.chaox.io/simulations) · [Website](https://chaox.io) · [Getting started](docs/getting-started.md) · [Run it yourself](#run-it-on-your-computer)**

![A simulation of a flock of birds in Chaox: its Python code, and beside it the flock as it moves.](.github/screenshot.webp)

A simulation is one Python file. Save this as `sim.py`:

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

```bash
pip install chaox               # Python 3.11 or later
chaox run sim.py -p n=500       # run it
chaox view .chaox/runs          # watch it in your browser
```

## What it does

- **One file, three places**: the same code runs live in the browser with sliders for its parameters, on a server for up to an
  hour, and on your computer ([the package](runtime/README.md)).
- **Runs you can check**: each keeps its code, parameters, seed and versions, and a recording to replay, compare and export
  ([runs](docs/runs.md)).
- **Sweeps** over many parameters and seeds, with charts of how the result depends on them.
- **Sharing** with versions, notes, data files and forks. What isn't published stays in your workspace.
- **Assistants** that write, check and compare simulations over MCP, from ChatGPT, Claude, Gemini or VS Code. You approve what
  runs ([connect](docs/connect.md)).

## How it fits together

```mermaid
flowchart LR
  people([People]) --> web[Web app<br>Angular]
  tools([Assistants, scripts]) -- MCP, HTTP --> api
  web --> player[Player page, sandboxed<br>Python in the browser]
  web --> api[API<br>.NET]
  api --> runner[Cloudrunner<br>Go]
  runner --> run[A run<br>one isolated pod each]
  api --> db[(PostgreSQL)]
  api & runner --> files[(Recordings)]
  api --> accounts[Accounts<br>sign-in, teams, plans]
```

## Run it on your computer

You need Docker with Compose v2, Make and Node.js 22.22.3+ (22.x) or 24.15+ (24.x). Chaox runs next to
[Accounts](https://github.com/jagveerllc/accounts), which signs people in and keeps their teams and plans, so its
repository starts both:

```bash
git clone https://github.com/jagveerllc/accounts.git
git clone https://github.com/jagveerllc/chaox.git
make -C accounts/dev up APPS=chaox    # builds everything from source, so the first time takes a while
make -C accounts/dev seed          # people, a team and plans
```

Open <http://localhost:17630> and sign in as `alice@example.com` with the password `dev-password-alice`.
In **Simulations**, choose **New simulation**, then **Example**. Create one of them and press **Run**.

**On one computer, server runs have no sandbox**: they are Python that runs in a container next to the others. That is fine for
you and people you trust. For everyone else, use the Helm chart, which isolates each run
([how](docs/self-hosting.md#executors-and-sandboxing)). Runs in the browser are always sandboxed.

`make -C accounts/dev down` stops it and keeps the data.

## Read on

- [All guides](docs/README.md), and [how the parts work together](docs/architecture.md).
- [Self-hosting](docs/self-hosting.md) with Helm, and [every setting](docs/configuration.md).
- [Google Analytics](docs/self-hosting.md#google-analytics) is off by default on self-hosted installations.
- [Changelog](CHANGELOG.md): what changed in each release. [Upgrades](docs/self-hosting.md#backups-and-upgrades) says how to take one.
- [Contributing](CONTRIBUTING.md): the development setup, the tests and how to send a change.
- [Security](SECURITY.md): how to report a vulnerability in private. Fixes go into the latest release.

## License

Chaox is free software under the [GNU Affero General Public License, version 3 only](LICENSE) ([NOTICE](NOTICE)). You may run
it, change it and charge for it. If people use your changed version over a network, offer them its source code: the
**Source code** link in the footer is there for that ([setting](docs/shared-settings.md)). The parts it shares with other apps
are in [packages](https://github.com/jagveerllc/packages), under the same license. The Python package
([`runtime/`](runtime/LICENSE)), the player ([`player/`](player/LICENSE)), its page ([`sandbox/`](sandbox/LICENSE)) and the
assistants' tools ([`shared/mcp/`](shared/mcp/LICENSE)) are under the Apache License 2.0 instead. Your simulations are
yours.

The name and the logo aren't covered by the license. [TRADEMARKS.md](TRADEMARKS.md) says how you may use them.
