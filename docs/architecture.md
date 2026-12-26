---
title: Architecture
description: "How Chaox runs simulations, stores recordings and isolates user code in the browser and on the server."
---

Chaox runs simulations written in plain Python with the `chaox` package. There is no build step: the same source
runs in the browser (Pyodide), on the server (CPython in the runtime image) and on a laptop. This page shows the
parts and how data moves between them; [CONTRACTS.md](CONTRACTS.md) has the exact interfaces and
[self-hosting.md](self-hosting.md) how to operate them.

## Parts

```text
browser                                        server

web app (Angular) ───────── /api ──────────▶  API (.NET) ─────────▶ PostgreSQL
  │                                             │      ▲    └──────▶ object storage: runs/{runId}/
  │ postMessage                        signed   │      │ signed
  ▼                                    requests ▼      │ callbacks
player page (/player/), in an                 cloudrunner (Go) ────▶ object storage (writes recordings)
iframe sandbox="allow-scripts":                 │      ▲
  @chaox/player                     starts a Job│      │ input, progress, recording files
  a Pyodide worker running chaox                ▼      │ (a one-time token per run)
                                              run pod (or process): the runtime image
                                              CPython, the supported packages, chaox, the run worker
```

| Part | Directory | What it is |
|---|---|---|
| `chaox` | `runtime/` | The Python package (Apache-2.0): parameters, the session and runner, channels, recordings, checks, the CLI and the guide. Depends on numpy only |
| `@chaox/player` | `player/` | A framework-free TypeScript player (Apache-2.0): draws live frames and replays recordings on canvas, with the parameters form and controls |
| Player page | `sandbox/` | A self-contained page (Apache-2.0) that hosts the player and, for live runs, runs `chaox` in Pyodide in a Web Worker. Served at `/player/` with Pyodide and the wheels; never loads anything from a CDN |
| Web app | `spa/chaox/` | The Angular app with Explore, the gallery, the workspace editor, runs and comparisons |
| API | `backend/` | .NET: simulations and versions, runs and their recordings, checks, access, usage, Chaox AI |
| Cloudrunner | `cloudrunner/` | Go: runs checks and server runs as Kubernetes Jobs (or local processes), hands each run its input and stores its recording |
| Runtime image | `docker/runtime.Dockerfile` | `python:3.14-slim` with the supported packages, `chaox` and the run worker: the image of every check and server run |

The images (`backend`, `frontend`, `cloudrunner`, `runtime`, `cloudrunner-standalone` for docker compose, and
`objstore` to create the bucket) are described in `docker/README.md`.

## One runtime, three hosts

The browser and the server run the same `chaox` with the same packages at the same versions. `runtime/packages.json`
pins the Pyodide release and the supported packages (numpy, scipy, pandas, networkx, SimPy, Mesa); the player
page vendors exactly those wheels (checked against `sandbox/runtime-lock.json`), the runtime image installs exactly
those versions (`docker/runtime/requirements.txt`), and CI fails if either drifts. CI also runs every example in
CPython and in Pyodide and compares the results. A laptop gets the package from PyPI (`pip install chaox`) and
whatever versions it installs, which `run.json` records.

## Data flow

**Editing.** The source of a simulation is stored in numbered versions; publishing locks one. Each version also
keeps its parameter schema (from `cx.params`) and the `chaox` version that last read it. The web app saves the
schema the player page reported for the code it ran; a server check of the saved code replaces it with the server's
reading. The editor uses the draft revision and file hashes to detect conflicts. Publication also
checks the reviewed visibility. A conflict leaves local edits available for review.

**Discovery and sharing.** [Explore](explore.md) lists the public simulations.
Visitors can open their published revisions, including their code and input files.
A replay is public only for verified server runs of published inputs submitted while public and
only while the simulation stays public. Drafts, browser uploads and sweeps stay in the workspace.
[Signed links](CONTRACTS.md#signed-file-links) grant temporary access to individual downloads.

**A browser run.** The web app sends the code, parameter values and settings to the player page with
`postMessage`. The page's worker steps a `chaox.Session` and streams each frame (a JSON header and binary buffers)
back to the page, which draws it. **Save run** asks the page for its recording, which
the web app checks and uploads (`POST /api/simulations/{id}/runs/upload`); the API stores the files under
`runs/{runId}/` and records the run.

**A server check or run.** The API checks access, entitlements and limits, reserves the usage, records the run and
sends the cloudrunner a signed request. The cloudrunner starts a worker with a one-time token for that run.
The run worker fetches its input from the cloudrunner with the token (and the simulation version's data files, which
the cloudrunner streams from object storage and the worker checks against their sha256 and makes read-only), runs the
simulation with `chaox.run` in a child process (which doesn't hold the token), and uploads the recording's files to the cloudrunner,
which writes them to object storage. The cloudrunner then calls the API back with the run's status (a signed
callback); the API also polls the cloudrunner, so a lost callback only delays the result. When the run has ended,
the API reads its `run.json`, records the summary, and settles its usage. A check goes the same way with smaller limits,
no usage and no recording: its result (problems, parameters, channels, timings) is the response.

**A sweep.** The API keeps the submitted source and a manifest of input file hashes with the experiment.
The scheduler admits child runs against the workspace limit and the sweep's current state. Replacing
draft files leaves these inputs intact. Deleting or expiring the sweep releases files with no other
references. See [retained inputs and exports](data-files.md#keeping-an-experiment-reproducible).

**A replay.** The web app fetches the run's `run.json` from the API and passes the recording to the player page,
which asks for each frame chunk as it plays; the web app fetches it from `GET /api/runs/{runId}/files/{path}` with
the user's credentials and hands it over. Browsers never talk to object storage.

**Retention.** Each run's expiry is fixed when it is created, from the workspace's `run_retention_days`; a sweeper
deletes expired runs and their recordings. Another one erases deleted simulations after 30 days.

## Sandboxing

Every simulation is arbitrary Python, so user code never runs where it could reach a user's session or the
service's credentials.

**In the browser.** User code runs only in the player page, loaded as `<iframe sandbox="allow-scripts">` (never
`allow-same-origin`) and served with a sandboxing Content-Security-Policy. Its origin is opaque: it has no
cookies, tokens or access to the app's storage or pages, and it may load only the player's own files
(`connect-src` is the player's runtime directory). It talks to the web app only through `postMessage`, and the web
app treats everything it sends as untrusted. The API reads no cookies: only the
`Authorization` header says who is asking, and a page of another origin has none to send. With `App:PlayerOrigin`
the page is also served from a host of its own, so even a browser bug in the sandbox would land on a site that holds
nothing of the app's ([The player page on its own origin](self-hosting.md#the-player-page-on-its-own-origin)).

**On the server.** With the Kubernetes executor (the Helm chart), each check and run is its own pod: non-root, a
read-only root filesystem, all capabilities dropped, no service-account token and no credentials, CPU, memory, time
and output limits, under gVisor when `cloudrunner.jobs.runtimeClassName` is set, and a default-deny NetworkPolicy
that lets it reach only the cloudrunner's worker port. Its one-time token opens only its own input and uploads,
and stops working when the run ends. With the process executor (docker compose), runs are subprocesses of the
cloudrunner's container: fine for one user or a trusted team, not a sandbox.
[Executors and sandboxing](self-hosting.md#executors-and-sandboxing) has the details.

**Between services.** The API and the cloudrunner share a secret, which run pods never hold. They use it in two
ways:

- **Requests to the cloudrunner.** Each is signed with HMAC-SHA256 over the method, the request target, a timestamp
  and the body ([request authentication](CONTRACTS.md#request-authentication)). The cloudrunner refuses a request
  without a signature, or with a timestamp more than one minute off, before it reads the body, and one whose
  signature doesn't match the body.
- **Callbacks to the API.** The cloudrunner signs each [callback](CONTRACTS.md#callbacks) with the same
  scheme and a fresh timestamp on each attempt. The API checks the signature and one-minute window,
  matches the run ID to the URL and verifies the recording location. Repeated reports cannot move a run
  backwards.

## Accounts and workspaces

Accounts signs people in and puts their workspaces, roles and plans into the access token. The API stores what it reads
there, checks it on every request and asks Accounts to reserve and charge usage. The app has no people, Teams or plans of
its own ([Workspaces, roles and plans](workspaces.md)). It sends no email either: it hands Accounts the few it has, such as
the one [when a run ends](runs.md#server-runs), and Accounts knows the address and who turned them off.
