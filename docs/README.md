---
title: Chaox documentation
description: "Write simulations in plain Python, run them in the browser, on a server or on your own machine, and run Chaox yourself."
---

Chaox is where you, or an AI agent working for you, write a simulation in plain Python, run it for real, check what
it did and share it. Start with [Getting started](getting-started.md).

## Using Chaox

- **[Getting started](getting-started.md)** — Compare three recorded days at a bank, then run your first simulation in the browser.
- **[Write a model in Python](model-walkthrough.md)** — One file from the first line to a run in the browser, on a server and locally with `pip install chaox`.
- **[Explore and compare](explore.md)** — Find public simulations, read guides, play recordings together and link to a published revision.
- **[Writing simulations](simulations.md)** — Learn the `chaox` API, including parameters, settings, the `sim` object, channels, patterns and rules.
- **[Channels](channels.md)** — See what metrics, points, networks, grids, values and logs show. Check colours, palettes and limits.
- **[Patterns](patterns.md)** — Model agents as NumPy arrays, networks, SimPy queues, Mesa models, ODEs, grids and cellular automata.
- **[Examples](examples.md)** — Browse complete simulations and their code.
- **[Runs](runs.md)** — Run in the browser or start server checks, quick runs and batches. Learn about recordings, linked comparisons, replay access, sweeps and retention.
- **[Data files](data-files.md)** — Use CSV, JSON, text and NumPy files in the Files tab. Check limits, versions, retained inputs and private exports.
- **[Chaox and GitHub](github.md)** — Start from a Python file on GitHub, add an Open in Chaox badge, and send each push to Chaox.
- **[Set up your assistant](connect.md)** — Connect ChatGPT, Claude, Gemini, Codex or Claude Code, step by step.
- **[Assistants and API keys](agents.md)** — What an assistant can do in one workspace, or on your machine with `chaox mcp`. Keys for scripts, and `chaox push`.
- **[Features](features.md)** — Explore Chaox AI, sharing and versions.
- **[Workspaces, roles and plans](workspaces.md)** — See who can do what, what a plan limits and what counts as usage.

## Running Chaox

- **[Self-hosting](self-hosting.md)** — Run Chaox next to Accounts with Helm or Docker Compose. Isolation of server runs, storage, traffic, backups and upgrades.
- **[Configuration](configuration.md)** — Find every setting that is Chaox's own.
- **[Shared settings](shared-settings.md)** — Configure Accounts, the name and look, links, proxies and [optional Google Analytics](shared-settings.md#google-analytics).

## How it works

- **[Architecture](architecture.md)** — Follow runs and recordings across services and packages. See how Chaox isolates user code.
- **[Service contracts](CONTRACTS.md)** — Look up the web API and service interfaces for storage, signed requests and callbacks, the cloudrunner, simulations, runs, sweeps, data files, checks, MCP and Chaox AI.
