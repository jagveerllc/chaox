---
title: Service contracts
description: "Chaox service contracts for storage, signed requests, simulations, runs, sweeps, files, checks, MCP and AI."
---

> API contracts between Chaox's services, and the API the web app (and any other client) uses. This document is
> the source of truth for both.

## Table of Contents

1. [Overview](#overview)
2. [Storage and Execution Contract](#storage-and-execution-contract)
3. [Backend ↔ CloudRunner Service (C10)](#backend--cloudrunner-service-c10)
4. [Frontend ↔ Backend API (C11)](#frontend--backend-api-c11)
5. [Runs API](#runs-api)
   - [Sweeps (C15)](#sweeps-c15)
6. [Recordings, frames and checks (C3, C4, C5)](#recordings-frames-and-checks-c3-c4-c5)
7. [Data files (C16)](#data-files-c16)
8. [Exports (C17)](#exports-c17)
9. [MCP tools and the inline player (C12, C14)](#mcp-tools-and-the-inline-player-c12-c14)
10. [Agents on a Chaox server: /mcp and API keys (C13)](#agents-on-a-chaox-server-mcp-and-api-keys-c13)
11. [AI agent API](#ai-agent-api)
12. [Model calls from runs (C18)](#model-calls-from-runs-c18)
13. [Status Enums](#status-enums)
14. [Refusals](#refusals)

---

## Overview

Chaox runs simulations written in plain Python with the `chaox` package: in the browser (Pyodide, in the sandboxed
player page) or on the server, where the cloudrunner runs them in the `runtime` image. These services make up a
deployment:

| Service | Language | Purpose |
|---------|----------|---------|
| Backend | .NET/C# | Main API: simulations, runs, recordings, workspaces, usage, AI; the hosted MCP endpoint for agents (`/mcp`) |
| CloudRunner | Go | Server checks and runs (quick and batch) as Kubernetes Jobs or local processes |
| Frontend | Angular/TypeScript | Web UI, player page, the AI agent's panel |

The `chaox` package's formats, the frame encoding (C3), the recording (C4) and the check result (C5), are in
[Recordings, frames and checks](#recordings-frames-and-checks-c3-c4-c5); the player page's host protocol (C9) is in
`sandbox/README.md`.

### External Integrations

| Service | Purpose |
|---------|---------|
| Accounts | Sign-in, workspaces, plans and usage (`Accounts:*`) |
| AI provider | The AI agent and simulations' model calls, optional: Gemini, Vertex AI, Anthropic or any OpenAI-compatible API (`Ai:Provider`) |
| PostgreSQL | One database for the backend |
| Object storage | Run recordings: Google Cloud Storage or any S3-compatible store |

---

## Storage and Execution Contract

This section is shared by the backend (.NET) and the cloudrunner (Go) with its run workers. Field and variable
names here are exact.

### Object references

- Objects are named by URIs whose scheme names the provider: `gs://<bucket>/<key>` (Google Cloud
  Storage) or `s3://<bucket>/<key>` (AWS S3 or any S3-compatible store such as MinIO).
- Each service reads and writes with its own configured credentials and endpoint, and reports full URIs in its
  provider's scheme and its own bucket (`Storage:Bucket` / `STORAGE_BUCKET`), never paths.
- Key layout:

| Key | Written by | Contents |
|---|---|---|
| `runs/{runId}/` with `run.json`, `sim.py`, `metrics.csv`, `logs.jsonl`, optional `llm.jsonl` and `frames/NNNNNN.cxf.gz` | the cloudrunner (server runs) or the backend (uploaded browser runs) | A C4 recording with manifest, source, metrics, logs, model calls when present (C18) and CXF frame chunks |
| `sweeps/{sweepId}/results.csv`, `points.csv` | the backend | A [sweep's](#sweeps-c15) results: a row per run, and the per-point aggregate |
| `simulations/{simulationId}/data/{sha256}` | the backend | A [data file's](#data-files-c16) bytes, shared across names, versions and retained sweeps of the same simulation. The cloudrunner reads them for the run pods |
| `simulations/{simulationId}/thumbnail/{sha256}` | the backend | The simulation's [thumbnail](#thumbnails), a PNG; one at a time (the one its row names) |

- `outputPath` must be `runs/{runId}` (relative, no `.` or `..` segments). Bucket names must match
  `^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$`.
- The backend deletes `runs/{runId}/` when it deletes a run: its simulation was deleted for good, a member deleted the run,
  or the run passed its retention ([workspaces.md](workspaces.md#plans), `run_retention_days`).
  Retention only removes ended runs whose usage has settled. If a recording cannot be deleted, the worker
  keeps the record for retry and continues past blocked batches on subsequent passes.

Browsers never reach the store: the backend streams recording files
([GET /api/runs/{runId}/files/{path}](#recording-files)). [Configuration](configuration.md) has both services' settings.

### Request authentication

The backend signs every request it sends to the cloudrunner. The cloudrunner runs arbitrary Python on request
and reads or cancels runs, so an unsigned request from any other pod is refused. The key is the same shared
secret as for callbacks: `CALLBACK_SECRET` in the cloudrunner, `CallbackAuth:SharedSecret` in the backend. Run
pods never hold it.

| Header | Value |
|---|---|
| `X-Chaox-Timestamp` | The time of signing, in Unix seconds (decimal) |
| `X-Chaox-Signature` | Lowercase hex HMAC-SHA256, keyed with the secret, of the canonical string below |

Canonical string (UTF-8; `"\n"` is a line feed, no other separators or spaces):

```text
METHOD + "\n" + TARGET + "\n" + TIMESTAMP + "\n" + BODY
```

- `METHOD`: upper case, for example `POST`.
- `TARGET`: the request target as sent on the request line: the path, plus `?` and the query
  string when there is one (for example `/run/3f2504e0-...`). No scheme or host.
- `TIMESTAMP`: exactly the `X-Chaox-Timestamp` value.
- `BODY`: the exact body bytes; empty for `GET` and `DELETE`.

For example, with the secret `chaox-test-secret`, `POST /build` (no real route) at
`1767225600` with the body `{"buildId":"3f2504e0-4f89-11d3-9a0c-0305e82c3301"}` has the signature
`71b565b4b68a8e150a08a12f80f1b5a0401a82415c27882103509429f4c4149e`, and `GET
/run/123e4567-e89b-12d3-a456-426614174000` with an empty body
`63d52759a8ac2a11452dee852f228e28784d10b6a12cdeb8c104b11f7045c7af` (the vectors the Go and .NET tests share).

The cloudrunner:

- rejects a missing or wrong signature, and a timestamp more than one minute from its clock in either direction,
  with `401`, comparing in constant time. A request can be replayed only within that window, and only as the same
  method, target and body (`POST /run` of an existing id is `409`, `DELETE` is idempotent).
- exempts only `GET /health`, `/health/live` and `/health/ready`.
- refuses to start without `CALLBACK_SECRET`.

The backend signs in a message handler on its HTTP client (inside the retry policy, so each attempt is signed
afresh).

Independently of the signature, a request can only name its own objects and the backend: `outputPath` must be
`runs/{runId}`, and `callbackUrl` must be a path (appended to `CALLBACK_BASE_URL`, which ends in `/api`) or an
absolute URL with the same origin (scheme, host and port) as `CALLBACK_BASE_URL`.

The same signature runs the other way for a run's model calls: the cloudrunner signs `POST /api/runs/{runId}/llm`
([C18](#model-calls-from-runs-c18)) exactly so (`TARGET` is the path it sends, `/api/runs/{runId}/llm`), and the API
refuses a missing or wrong signature, or a timestamp more than one minute off, with `401`; missing, malformed or stale
headers are refused before any of the body is read. Callbacks are signed the same way ([below](#callbacks)).

Both routes are for the cloudrunner alone, which calls the API itself. A request that a proxy passed on, which its
`X-Forwarded-For` shows, is `404` whatever it is signed with, and so is every one that reaches the web app's nginx.

### Callbacks

The cloudrunner process (never a run pod) POSTs a run's status to the request's `callbackUrl`, by default
`/runs/{runId}/callback` under `CALLBACK_BASE_URL`, that is `POST /api/runs/{runId}/callback`:

- Body: C10 RunStatus ([below](#runstatus)), JSON, at most 4 MiB + 64 KiB (`413` beyond). The cloudrunner writes it
  without HTML escaping (Go's `SetEscapeHTML(false)`), so a recording's `summary` and `error`, taken from its
  `run.json` (at most 4 MiB), arrive the size they are.
- Signed like every other request between the two ([Request authentication](#request-authentication)):
  `X-Chaox-Timestamp` and `X-Chaox-Signature` over the method, the path it is posted to, the timestamp and the exact
  body bytes, keyed with `CALLBACK_SECRET` (the backend's `CallbackAuth:SharedSecret`), and signed afresh for each
  attempt. The backend compares in constant time; a missing or wrong signature, or a timestamp more than one minute
  off, is `401`. A repeat within that window is possible only for the same request. Any pod may ask, so nothing is
  parsed before the signature is checked: headers that are missing, malformed (not 64 hex
  digits) or stale are refused before the body is read, and the body is checked as bytes, then parsed.
- The body's `runId` must equal the path id (`400` otherwise).
- The backend accepts `outputUri` only if its scheme is the backend's `Storage:Provider`, its bucket is
  `Storage:Bucket`, and its key is `runs/{runId}` or under it (`400` otherwise).
- An unknown `status` is `400`; an unknown run (or an uploaded browser run) is `404`. Anything else is `200`,
  including a report that changes nothing (repeated, late or out of order: statuses only move forward).
- Delivery may be retried; a repeat changes nothing. If a callback is lost (for example the cloudrunner
  restarted), the backend reconciles by asking `GET /run/{runId}` (the status poller every 30 seconds, and a quick
  run's own wait every 5 seconds), so lost callbacks only delay results.

---

## Backend ↔ CloudRunner Service (C10)

What the backend sends and how it reads the answers. The cloudrunner's side (executors, run pods, per-run tokens,
limits per kind) is its own documentation; the request and response shapes here are shared. All bodies are JSON,
camelCase; every request is [signed](#request-authentication). The backend's client is
`Chaox.Infrastructure.Runs.HttpCloudRunnerService`; `CloudRunner:BaseUrl` points at the cloudrunner and
`CloudRunner:TimeoutSeconds` (default 30) bounds the complete request and response, including the body.
A check uses `CloudRunner:CheckTimeoutSeconds` (default 180) instead. Keep it above the cloudrunner's wait for a
check to start (`JOB_START_ALLOWANCE_SECONDS`, at least `CHECK_TIMEOUT_SECONDS`) plus `CHECK_TIMEOUT_SECONDS`.
The API buffers at most 4 MiB per response. Only `GET`s are retried (3 times, 1, 2 and 4 seconds apart, on 408, 429
and 5xx); a check is never sent twice.

### POST /check

```json
{"checkId": "6f1c…", "personId": "0b7e…", "source": "import chaox as cx\n…", "params": {"n": 30}, "seed": 1}
```

`checkId` is a new UUID per check. `personId` is the id of the person who asked for it: the cloudrunner shares its places and
its time out by person, whichever workspace the check is for. `params` and `seed` are left out when the caller gave none. `"static": true` asks for a
[static check](#check-results-c5), and is left out otherwise. `data` (the simulation
version's [data files](#on-the-server-the-cloudrunner-and-run-pods), `[{name, size, sha256, key}]`) is there when the
check is of a simulation that has some.

| Answer | The backend |
|---|---|
| `200` with a C5 result (a JSON object) | Passes it on whole to its caller. Reads `ok`, `problems` (the first `error`), `params` and, when present, `chaox` (the runtime version) |
| `504` (the check's worker started, then passed `CHECK_TIMEOUT_SECONDS`) | Answers a failed C5 result: `{"ok": false, "problems": [{"severity": "error", "message": "The check took too long…", "phase": "limit"}], "timedOut": true}` |
| `503` with `{"error": "…", "code": "check-not-started"}` (the worker didn't start within `JOB_START_ALLOWANCE_SECONDS`, at least `CHECK_TIMEOUT_SECONDS`: no room for its pod yet, say). The code never ran | `503` with `code` `check-not-started` and `Retry-After: 30` |
| `429` (no place in time: `MAX_CONCURRENT_CHECKS` run, or two of this person) | `503` with `code` `checks-busy` and `Retry-After: 5` |
| `429` with `{"error": "…", "code": "check-time-used"}` and `Retry-After` (this person's checks ran for `CHECK_MINUTES_PER_HOUR`) | `429` with `code` `check-time-used` and the same `Retry-After` |
| Anything else, or no answer | `503` with `code` `cloud-runner-unavailable` |

### POST /run

RunRequest:

```json
{
  "runId": "123e4567-e89b-12d3-a456-426614174000",
  "kind": "quick",
  "source": "import chaox as cx\n…",
  "params": {"n": 30},
  "changes": [{"step": 120, "params": {"density": 0.6}}],
  "seed": 2840129935,
  "steps": 600,
  "dt": 0.02,
  "recordEvery": 2,
  "maxFrames": 2000,
  "timeLimitSeconds": 60,
  "cpuMillicores": 1000,
  "memoryMb": 1024,
  "outputPath": "runs/123e4567-e89b-12d3-a456-426614174000",
  "callbackUrl": "/runs/123e4567-e89b-12d3-a456-426614174000/callback"
}
```

| Field | Sent | Notes |
|---|---|---|
| `runId` | always | The run's id (lowercase UUID) |
| `kind` | always | `quick` or `batch` |
| `source` | always | The Python source, at most 256 KiB of UTF-8 |
| `params` | always | A JSON object of parameter values (`{}` for none) |
| `changes` | when the caller gave some | [New values of live parameters](#changes-while-a-run-goes-on-c1), at most 256 KiB |
| `seed` | always | 0 to 2^32-1. The backend chooses one when the caller gave none, so every run is reproducible |
| `steps`, `dt`, `recordEvery` | when the caller gave them | Left out: the simulation's `cx.settings` (and the runtime's frame spacing) decide |
| `maxFrames` | always | 2000 |
| `timeLimitSeconds`, `cpuMillicores`, `memoryMb` | always | Quick runs: `Runs:Quick:*`. Batch runs: what the caller asked within `Runs:Batch:*`, and `timeLimitSeconds` within the workspace's `max_run_minutes` (when the caller asked for none, the default cut to it). The cloudrunner may cap them further per kind |
| `outputPath` | always | `runs/{runId}` |
| `callbackUrl` | always | `/runs/{runId}/callback`, relative to `CALLBACK_BASE_URL` |
| `data` | when the version has data files | `[{name, size, sha256, key}]`, sorted by name: the [data files](#on-the-server-the-cloudrunner-and-run-pods) of the version the run runs (C16) |

| Answer | The backend |
|---|---|
| `202 {runId, status: "queued"}` | Marks the run submitted |
| `409` (the id exists) | The same: an earlier attempt, whose answer was lost, created it |
| Anything else, or no answer | Ends the run with status `error` (`{"message": "The run could not be started on the server…"}`), releases its usage reservation, and sends `DELETE /run/{runId}` in case a run was created after all |

### GET /run/{runId}

#### RunStatus

The answer, and also the callback body:

```json
{
  "runId": "123e4567-e89b-12d3-a456-426614174000",
  "status": "completed",
  "stepsCompleted": 600,
  "startedAt": "2026-11-02T10:00:00Z",
  "completedAt": "2026-11-02T10:00:04Z",
  "durationSeconds": 4,
  "cpuMillicores": 1000,
  "outputUri": "s3://chaox/runs/123e4567-e89b-12d3-a456-426614174000",
  "summary": {"mean_height": 31.5},
  "error": null
}
```

| Field | The backend |
|---|---|
| `status` | `queued` (proof it was submitted), `running` (the run starts: `startedAt`), or a terminal one: `completed`, `time_limit`, `failed` (the simulation raised; `error` is the C1 error), `canceled`, `error` (no result; `error` is `{"message", "phase"?}`: `phase` `limit` means a limit stopped the user's code: out of memory, a step past the time limit, an oversized recording, an eviction for writing more than its disk allows; `phase` `code` means the user's code ended its own process without a usable recording once it had started: it exited (any exit code, chaox failing under it included), was killed by a signal, or removed or replaced its recording; without a phase the infrastructure failed: lost, evicted under node pressure, the Job's deadline, a broken image or the worker failing before the code started. The cloudrunner's README lists every case under "How a run ends"). Anything else is refused |
| `stepsCompleted` | Shown on the run |
| `startedAt`, `completedAt`, `durationSeconds` | The run's own clock (its container or process). A [charged](#runs-api) run is billed by `durationSeconds`, else `completedAt - startedAt`, else (from a cloudrunner that reports neither, and for a cancel, which gets no report) the times the API saw |
| `cpuMillicores` | The CPU the run had; billed, never above what it asked for |
| `outputUri` | The recording's prefix, for `completed`, `time_limit` and `failed` runs that recorded something; checked like a callback's |
| `summary`, `error` | From the user's code: kept when they are JSON objects within 64 KB (summary) and 32 KB (error; else only its `message`) |

`404` means the cloudrunner doesn't know the run: the status poller ends a submitted run it can't find with
status `error` once 5 minutes have passed since it was submitted. Any other failure leaves the run alone until
the next poll. A replica recovering a finished run that cannot read object storage returns `502` for transient
read errors so the same recording can be reconciled later.

### DELETE /run/{runId}

Stops the run; the cloudrunner sends no callback for it. `200` with the run's final [RunStatus](#runstatus) when the
replica that answers holds the run: `canceled`, with `startedAt` and `durationSeconds` (from its start to the stop) if
it had started, or how it ended if it ended before the stop (a repeated `DELETE` answers the same). `204` when the run
was stopped through the executor alone (another replica's, or one that restarted), and `404` (nothing to stop): all
three count as stopped. Anything else means the run may still be going: a person's cancel then answers `503`
`run-not-stopped` and changes nothing.

Before a person's cancel stops a submitted run, the backend asks `GET /run/{runId}` and applies the answer like a
callback: a run that started (`running`, `startedAt`) is charged for the time it ran, and one that ended meanwhile
keeps its end and isn't stopped. Without an answer the cancel goes on with what the backend knows. It then applies the
`DELETE`'s `200` the same way: a run that ended first keeps that end, and a `canceled` one that had started is charged
for its `durationSeconds`, so a start counts even when both its callback and the question before were lost.

### When the backend ends a run itself

The status poller (every 30 seconds, for runs older than 30 seconds) asks the cloudrunner first and takes its
answer. Each poll extends usage reservations before it asks anything, then asks about active runs, oldest first,
four at a time, for at most a minute, and stops early after three requests in a row went unanswered (the
cloudrunner is down or hung); the runs it didn't get to wait for the next poll. The minute only cuts off status
requests still waiting for an answer: a run whose answer came in is saved and finished (usage settled, `run.json`
read, `DELETE /run/{runId}` sent for one it ended). Without a usable answer it ends a
run with status `error` and sends `DELETE /run/{runId}` when:

| Case | After |
|---|---|
| Saved but never accepted by the cloudrunner (the API stopped while submitting) | 2 minutes |
| Accepted, still `queued` at the cloudrunner | 30 minutes |
| `running` past its time limit | the time limit plus 2 minutes |
| Unknown to the cloudrunner (`404`) | 5 minutes after it was submitted |

### Health

`GET /health`, `/health/live`, `/health/ready`. The backend's `/health` reports the cloudrunner as degraded when its
`/health` doesn't answer `2xx` within 5 seconds.

---

## Frontend ↔ Backend API (C11)

Everything is under `/api`. Bodies are JSON with camelCase names, timestamps are ISO 8601 UTC, ids are lowercase
UUIDs. Unknown request fields are ignored.

### Authentication and access

People sign in through Accounts. The web app sends their access token as `Authorization: Bearer <token>`. The API sets and
reads no cookies and takes no token from an address, so a request that a browser sends by itself is a visitor's.

**API keys** (`Bearer chx_…`, [C13](#api-keys)) work on `/api` too, so scripts can use it. A key with `read` may use the `GET`
routes of simulations, data files, runs, sweeps and workspaces. A key with `run` may also check, run, sweep and cancel.
Everything else (saving, publishing, deleting, uploading, Chaox AI, keys) needs a person: a key gets `403`
`insufficient-scope`, and so does one without the scope. A key works in the one workspace it was made for:
`GET /api/workspaces` lists only that one, and elsewhere it sees what a visitor sees. The person's role still decides, so a
Viewer's key can't start a run. Connected assistants can't use `/api`.

Access in the tables below:

| Access | Who |
|---|---|
| Anyone | Signed in or not |
| Readers | Members of its workspace (any role). Others see only published versions of a public simulation, and verified server runs of public releases while that simulation stays public, and neither while a moderator hides it or its maker, nor when they and its maker [blocked each other](workspaces.md#handles-and-profiles) |
| Members | Members of the named workspace, in any role. Others get `404` |
| Editors | Members, Admins and Owners of the simulation's (or the named) workspace. Viewers get `403`, others `404` |
| Signed in | Any account |

A [secret link](#secret-links) lets anyone read the one thing it opens.

Content the caller can't read is `404`, so private IDs aren't revealed. A workspace whose plan doesn't include Chaox answers
`403` `product-not-included`. Not signed in where it is needed: `401`.

### Configuration

`GET /api/config` (anyone, never cached) has what every app's has (`app`, `signIn`, `account`, `customization`, `bugReports`,
`textOnlyBugReports` to skip screenshots, logs and page details, `supportAnswersBugReports` when Support takes them) and
Chaox's own `settings`:

```json
{
  "ai": {"models": [
    {"id": "example-model", "name": "Example Model", "usageMultiplier": 1, "default": true},
    {"id": "example-large", "name": "Example large", "usageMultiplier": 2, "default": false}
  ]},
  "runs": {"onServer": true, "saved": true, "quickTimeLimitSeconds": 60, "maxCpuMillicores": 4000, "maxMemoryMb": 8192, "maxTimeLimitSeconds": 3600, "maxUploadBytes": 31457280, "maxSweepRuns": 10000},
  "data": {"enabled": true, "maxFileBytes": 26214400, "maxFiles": 20, "maxTotalBytes": 104857600},
  "player": {"url": "/player/"}
}
```

| Field | Meaning |
|---|---|
| `ai.models` | The models people may choose for Chaox AI and for `cx.llm` ([Choosing a model](configuration.md#choosing-a-model)): `Ai:Model` first (`default: true`), then each entry of `Ai:Models` with its `name` and `usageMultiplier` (above 0, at most 1000: what one of its uncached input tokens counts as in `ai_tokens`, the relative cost that the menu shows). Empty when AI is off. The menu appears with two or more |
| `runs.onServer` | Server runs and checks are on (`CloudRunner:BaseUrl`). A workspace also needs its `cloud` feature to start one |
| `runs.saved` | Recordings can be saved and served (`Storage:Bucket`) |
| `runs.*` | The server's caps for the run form: a quick run's fixed time limit, the most CPU, memory and time a batch run may ask for, the largest recording an upload may hold and the most runs of a sweep. The workspace's plan may allow less |
| `data.*` | [Data files](#data-files-c16) can be uploaded (`Storage:Bucket`), and `Data:*`: the largest file, and the most files and bytes of a version. The browser holds a run to the same total |
| `player.url` | Where the web app frames the player page (C9): `/player/`, or `{App:PlayerOrigin}/player/` when it has an origin of its own |

### Pages of a list

The simulation, run and sweep lists answer `{items, nextCursor}`: at most `limit` items (50 without one, and never more
than 100), and the `cursor` of the page after them, `null` on the last one. A cursor is opaque and belongs to the list,
filters and order it came from. Items added or deleted meanwhile never make a page skip or repeat others. A `cursor` of
another list is `400`.

### Simulations

A simulation is Python source (`sim.py`, the `chaox` API) in numbered versions. The highest version is current and
editable; publishing locks it and starts the next one from it. Each version also carries its **parameter schema**
(`paramsSchema`) and the **runtime version** (`runtimeVersion`, the `chaox` version that last read or ran it), and
its **[data files](#data-files-c16)** (`dataFiles`).

| Method | Path | Access | Body → answer |
|---|---|---|---|
| GET | `/api/simulations?cursor&limit&packages&hasDataFiles&q&sort&author&following` | Anyone | The gallery: public simulations that have a published version, newest first → `200` a [page](#pages-of-a-list) of `SimulationSummary`. [Filters and order](#gallery-filters): `packages`, `hasDataFiles`, `q`, `sort`, `author`, `following` |
| GET | `/api/workspaces/{slug}/simulations?cursor&limit&packages&hasDataFiles&q&sort` | Members | The workspace's simulations, newest first → `200` a [page](#pages-of-a-list) of `SimulationSummary`, with the gallery's [filters and order](#gallery-filters) |
| POST | `/api/workspaces/{slug}/simulations` | Editors | `CreateSimulation` → `201 {id}`, `Location: /api/simulations/{id}`; `402` `limit-reached` (`simulations`) |
| GET | `/api/simulations/examples` | Anyone | The examples a new simulation can start from (`runtime/examples/`, those that need no data file and no model), by title → `200 [{id, title, description, packages, code}]`. The web app has a picture of each at `/examples/{id}.png` |
| GET | `/api/simulations/{id}` | Readers | → `200 SimulationDetail` |
| GET | `/api/simulations/{id}/versions/{versionId}` | Readers | → `200 VersionDetail` |
| PUT | `/api/simulations/{id}/current` | Editors | `{sourceCode, paramsSchema?, runtimeVersion?, expectedRevision?, expectedFiles?}` → `204` with `X-Chaox-Revision` |
| PUT | `/api/simulations/{id}/info` | Editors | `{name, description?, gitHubUrl?}` → `204`. A field left out is removed |
| PUT | `/api/simulations/{id}/readme` | Editors | `{readme, expectedReadme?}` → `204`; `409` `draft-conflict` when the readme isn't `expectedReadme` any more (somebody else saved another) |
| PUT | `/api/simulations/{id}/visibility` | Editors | `{isPublic, thumbnail?}` → `204`. `thumbnail` as in [Thumbnails](#thumbnails) |
| POST | `/api/simulations/{id}/versions` | Editors | `{notes?, isPublic?, hideEarlier?, thumbnail?, expectedRevision?, expectedPublic?, expectedFiles?}` (or no body): publish the current version (its data files with it), with [notes](#version-notes) on it, and say [who can open the simulation](#who-can-open-a-simulation) → `204` with `X-Chaox-Revision` for the new draft; `400` when the notes are too long, `409` when the simulation has 500 versions |
| POST | `/api/simulations/{id}/versions/{versionId}/publish` | Editors | `{expectedPublic?, thumbnail?}`: publish a private checkpoint → `204` |
| POST | `/api/simulations/{id}/versions/{versionId}/hide` | Editors | Take a published version back to a private checkpoint → `204`, also when it is one already; `404` for a draft |
| POST | `/api/simulations/{id}/fork` | Signed in (see workspaces.md) | `{workspace?, version?}` (workspace slug, published version number) → `201 {id}`; `403` `fork-not-allowed`; `402` `limit-reached`; `503` `data-files-unavailable` when the data files couldn't be copied (nothing is saved) |
| GET, PUT, DELETE | `/api/simulations/{id}/data[/{name}]` | Readers / Editors | [Data files](#on-the-server-the-api) of a version |
| PUT, DELETE | `/api/simulations/{id}/thumbnail` | Editors | [Thumbnail](#thumbnails): the PNG as the raw body, with `Content-Length` → `200 {url, sha256}`; `DELETE` → `204` |
| GET | `/api/simulations/{id}/thumbnail?v` | Readers | The [thumbnail](#thumbnails) (`image/png`); `404` when it has none |
| GET | `/api/pages/simulations/{id}` | Anyone | The [head](#public-pages-and-oembed) of a public simulation's page: `<title>`, `<meta>` and `<link>` elements (`text/html`) |
| GET | `/api/oembed?url&format&maxwidth&maxheight` | Anyone | [oEmbed](#public-pages-and-oembed) for a link to a public simulation with a published version → `200` (JSON); `404` otherwise, `501` for a `format` but `json` |
| DELETE | `/api/simulations/{id}?permanent` | Editors | Moves it to the [Deleted list](#deleted-simulations) → `204`; with `permanent=true` it goes for good, from the list too. `404` when it isn't there, or is on the list already |
| POST | `/api/simulations/{id}/restore` | Editors | Takes it off the Deleted list → `204`; `402` `limit-reached` when the workspace has no room for it; `404` when it isn't on the list |
| GET | `/api/workspaces/{slug}/simulations/deleted?cursor&limit` | Editors | The [Deleted list](#deleted-simulations), newest first: `{items: [{id, name, eraseAtUtc}], nextCursor}` |
| POST | `/api/simulations/{id}/check` | Editors | [Server check](#server-checks) |

#### Deleted simulations

A deleted simulation is on its workspace's Deleted list for 30 days, until `eraseAtUtc`. For everyone and on every other route
it is gone at once (`404`), with its versions, files, runs, sweeps and secret links, and it doesn't count toward the plan's
`simulations`. Its sweeps are canceled and its server runs stopped. Restoring it brings everything back as it was, public or
private, except runs that expired in the meantime.

After the 30 days, or at once with `permanent=true`, a worker erases it: versions, data files, picture, sweeps, runs and
recordings. While a run's usage isn't reported yet, or storage can't delete a file, the rest is kept and tried again. API keys
and assistants can't use these routes.

`CreateSimulation`: `{name, description?, sourceCode?, paramsSchema?, runtimeVersion?, defaultRunSettings?,
isPublic, gitHubUrl?}`. `name` 1 to 200 characters, `description` at most 1,000, `defaultRunSettings` (free text the web app
may use for its run form) at most 50,000. Without `sourceCode` (or with an empty one) the simulation starts from a
**starter**: a bouncing-ball example of the `chaox` API with parameters `n`, `gravity` and `bounce`, and its schema.
`gitHubUrl` is the Python file it comes from, `https://github.com/{owner}/{repository}/blob/{branch}/{path}.py` with at
most 500 characters. The API only keeps and shows it: a browser gets the file, from `raw.githubusercontent.com`.

`SimulationSummary`: `{id, workspaceId, createdByUserId, name, createdAtUtc, versionCount, isPublic, packages,
hasDataFiles, thumbnail, description, forkCount, updatedAtUtc, author, publishedVersionCount, hidden}`.
`publishedVersionCount` counts only releases. In workspace lists `versionCount` also includes the draft and
private checkpoints. Selecting public visibility does not publish a draft.
`packages` (the [supported
packages](#gallery-filters) the code imports, in C7 order) and `hasDataFiles` describe the version the gallery shows:
the latest published version, with fallback to the draft only inside a workspace. Public lists
count only explicitly published versions and omit unpublished simulations. `thumbnail` is `{url, sha256}` or `null`.
`forkCount` counts every simulation forked from it, private ones too (they are counted, never named). `updatedAtUtc`
is when the shown version's code was last saved (in a workspace's list, any version's, its draft's included).
`author` is the [profile](#profiles-and-reports) of the person or Team whose workspace holds it, or `null` while they have no
handle. `hidden` says that a moderator hid it, which only its workspace sees.

`SimulationDetail`:

```json
{
  "id": "…", "workspaceId": "…", "workspaceSlug": "ada", "role": "Owner", "canEdit": true,
  "createdByUserId": "…", "name": "Bouncing balls", "description": null, "createdAtUtc": "…",
  "defaultRunSettings": null, "isPublic": false, "gitHubUrl": null,
  "currentVersionId": "…",
  "currentSourceCode": "import numpy as np\nimport chaox as cx\n…",
  "currentParamsSchema": [{"name": "n", "kind": "integer", "default": 30, "min": 1, "max": 500, "help": "Number of balls"}],
  "currentRuntimeVersion": "0.3.0",
  "readme": "# Bouncing balls\n…",
  "versions": [{"id": "…", "versionNumber": 1, "isLocked": false, "isPublished": false, "createdAtUtc": "…", "lastUpdatedAtUtc": "…", "runtimeVersion": "0.3.0",
                "dataFiles": [{"name": "cities.csv", "size": 1832, "sha256": "2a2b86e7…", "uploadedAtUtc": "…"}],
                "notes": null}]
}
```

`workspaceSlug` and `role` are set only for members of the simulation's workspace (`null` otherwise); `canEdit`
says whether the caller may change it, start runs and check it. `currentParamsSchema` and `currentRuntimeVersion`
are `null` when unknown. `thumbnail` is `{url, sha256}` (as in summaries) or `null`. `author`, `hidden` and `forkCount` are as
in summaries, but a link to a draft gives an `author` without a `handle` when nothing of theirs is public; `forkedFrom` is `{id, name}` of the simulation it was forked from while the caller may read that one
(it has a public release, or they are a member of its workspace), else `null` (also when it wasn't forked, or that one is gone).
`class` is the name of the [class](#classes) that it is a copy from, for members of its workspace, else `null`.

Outside the workspace, `versions` contains only explicitly published versions and all `current*` fields describe the latest
published one. Drafts, uploads and simulations without a public release return `404`. The name, description and
readme are shared metadata. Saving these updates every public version immediately. Forks copy the selected
published version, defaulting to the latest, and begin private. Explicit draft selections return `404` even for
members. With no published version, only an editor copying within the same workspace can fork the draft.
A same-workspace copy adds ` (Copy)` to the name, shortening the original name as needed to fit.

A locked version is immutable. Only a version with `isPublished: true` is eligible for public sharing.
Editors can publish a chosen checkpoint using `POST /api/simulations/{id}/versions/{versionId}/publish`
with `{"expectedPublic":true}` or `false` matching the reviewed visibility. It leaves the draft intact.
A stale audience, a draft or an already released version returns 409.
`POST …/versions/{versionId}/hide` takes a published version back (`isPublished: false`). Pinned links, embeds and
public replays of it answer `404` from then on. Without another published version nobody outside the workspace
can open the simulation. Forks stay.

#### Who can open a simulation

Everyone can open a simulation with `isPublic: true` and a published version. Publishing can set both at once:
`isPublic` in `POST /api/simulations/{id}/versions` changes the visibility in the same transaction, and
`hideEarlier: true` hides the versions published before, for a simulation that opens with this version only.

`draftRevision` is an opaque token on a member's draft. Send it as `expectedRevision` on save or publish. The
next save should use the returned `X-Chaox-Revision`. Save and publish can also check `expectedFiles` against
the full map of filenames to SHA-256 digests (empty object for no files). When data storage is enabled, the
editor sends this map when saving a parameter schema computed in the browser. Publication can additionally
check `expectedPublic` against the reviewed visibility. These optional checks run under the simulation data
lock. A mismatch returns `409 draft-conflict` without applying the write. Preserve local edits and review a
fresh copy before retrying.

`VersionDetail`: `{id, versionNumber, isLocked, isPublished, createdAtUtc, lastUpdatedAtUtc, sourceCode, paramsSchema,
runtimeVersion, dataFiles, notes}`. `dataFiles` is the version's [data files](#on-the-server-the-api) by name (`[]` for
none).

**Source.** At most 256 KiB of UTF-8, on every route that takes source (`400`, error code
`SimulationSourceTooLarge`).

**Parameter schema.** A JSON array of C1 ParamJSON objects, at most 64 KiB of JSON and 200 parameters:

| Key | Rules |
|---|---|
| `name` | Required. A Python identifier not starting with `_`, at most 64 characters; unique |
| `kind` | Required. `number`, `integer`, `boolean` or `choice` |
| `default` | Required. `boolean`: `true`/`false`. `number`: a finite number. `integer`: a whole number. `choice`: one of `options` |
| `min`, `max`, `step` | `number` and `integer` only (whole numbers for `integer`); `min` ≤ `default` ≤ `max`; `step` > 0 |
| `options` | `choice` only, required: 1 to 100 values, each text (at most 200 characters), a finite number or a boolean |
| `help` | Text, at most 2,000 characters |
| `unit` | Text, at most 100 characters |

An invalid schema is `400` with a detail whose `field` is `paramsSchema` and `code` `InvalidParamsSchema`. The stored
form is normalized: known keys only, in the order above, `null`s left out (numbers may lose a trailing `.0`, and
non-ASCII text may come back JSON-escaped). `runtimeVersion` is a version string such as `0.3.0`
(`[0-9A-Za-z][0-9A-Za-z.+-]{0,31}`).

**How the schema changes.** On `PUT .../current`, a schema sent with the source replaces the stored one (with
`runtimeVersion`, when sent); without one, the stored schema is kept if the source didn't change and cleared if it
did (it described the old source). Adding, replacing or removing a data file clears the draft's stored schema,
since code can derive parameters from files. Replacing a file with identical bytes keeps it.
A [server check](#server-checks) of the current version's saved source
overwrites both with what the server's runtime found, and a server run of that source sets the version's
`runtimeVersion` from its recording, each only if the version still has the code that was checked or run: a save
made while a check waited for the cloudrunner keeps its own schema. Publishing carries both into the next version;
forking copies them.

#### Version notes

`notes` is what the publisher said changed in a version, as plain text, or
`null`: always `null` on the editable version, since notes are given when publishing locks it. The server keeps them
as plain text: line breaks become `\n`, control characters other than tabs and line breaks are dropped, the ends are
trimmed, and blank notes are `null`. At most 2,000 characters, after that cleaning (`400` with the message
"Notes may be at most 2000 characters." beyond it, and nothing is published). Clients show them as text, never as
Markdown or HTML.

#### Gallery filters

`GET /api/simulations` narrows the gallery to simulations whose latest published version:

- `packages`: imports every package named, comma-separated (or the parameter repeated): `packages=numpy,networkx`.
  The names are the supported packages (C7): `numpy`, `scipy`, `pandas`, `networkx`, `simpy`, `mesa`; anything
  else is `400`. A version's packages are read from its source whenever it is saved, by its import statements (`import
  a, b as c` and `from a.b import c` at the start of a line, indented ones too), so they need no run.
- `hasDataFiles`: `true` has [data files](#data-files-c16), `false` has none.
- `q`: the simulation's name or description contains every word of it (words split at whitespace, the first 10,
  case-insensitive, `%` and `_` plain characters), at most 200 characters (`400` beyond).
- `author`: is by this person or Team, the `id` of their [profile](#profiles-and-reports).
- `following`: with `true`, is by someone the caller follows. Nothing for a visitor.

Filters combine (all must hold), and what they leave comes in the order `sort` names:
`newest` (the default, by creation), `updated` (by `updatedAtUtc`: the latest published code first) or `forks` (most
forked first); ties go newest first. Anything else is `400`. `GET /api/workspaces/{slug}/simulations` takes the same
filters and orders, applied to the version each of its simulations shows (the latest published one, or the editable
one while none is published, as in `SimulationSummary`); its `updated` counts saves of any version.

Visitors who aren't signed in share an answer of the gallery for 30 seconds: the first page of 24, or of the default size, in each order and
with each `hasDataFiles`. An answer to any other question is made anew each time, and so is every answer for a person or a key. Withdrawals
may remain listed for that period, but direct reads check access again. The gallery and sitemap include the
applied item and profile feed positions in their cache keys. A new moderation decision invalidates existing answers
across replicas when its cursor commits.

#### Public pages and oEmbed

What other sites and search engines read of the public simulations. All of it is anonymous, tells nothing about a simulation
without a public release (the same `404` as for one that doesn't exist), and builds absolute URLs from `App:PublicUrl`.

- **Head.** `GET /api/pages/simulations/{id}` is for the app shell's `<head>`, one element a line, every value
  HTML-escaped: the shared packages' `PublicPage` (title, canonical address, description, Open Graph and X card) with the
  simulation's name, its description (without one, "A simulation by {author}, in plain Python. Run it in your browser.") and
  its [thumbnail](#thumbnails), and the oEmbed discovery link. It is sent with `Content-Security-Policy: default-src 'none';
  sandbox`. The frontend's nginx includes it into `index.html` on `/simulations/{id}` and `/embed/{id}` with SSI
  (`PAGE_HEAD_UPSTREAM`, [Web server](configuration.md#web-server)), without the reader's token. When it fails or takes
  more than a second, the shell keeps its own title.
- **Search engines.** `GET /robots.txt` keeps them out of people's own pages, and `GET /sitemap.xml` has every public
  simulation, the latest first, at most 50,000. It can be ten minutes old. nginx passes both on.
- **oEmbed** ([oembed.com](https://oembed.com)). `url` is a link to `/simulations/{id}` or `/embed/{id}` (a slash at
  the end is fine) on `App:PublicUrl`'s host and port (any scheme's default port counts as the default one); its
  `version`, `seed` and `p.<name>` query values are kept for the embed. The answer is the `rich` type: `{version: "1.0", type:
  "rich", title, author_name?, author_url?, provider_name: "Chaox", provider_url, cache_age: 0, html, width,
  height}`, where `html` is an `iframe` element of `{App:PublicUrl}/embed/{id}?…` with `title`, `width`, `height`,
  `style`, `loading` and `allow` (the [embed page](self-hosting.md#embedding-simulations-on-other-sites), every value
  escaped), `width` 800 and `height` 560 unless `maxwidth`/`maxheight` are
  smaller, and `author_*` are the [`author`](#simulations)'s name and their page `/u/{handle}` (left out when it has none). The head
  and oEmbed send `Cache-Control: no-store` because visibility can change. An unavailable version pin
  returns `404` from oEmbed.

#### Thumbnails

A simulation's thumbnail is one frame of a run, drawn in the browser by `@chaox/player` (`exportImage`,
[Exports](#exports-c17)) and uploaded by the web app; nothing is rendered on the server. It sets one from the last frame
when a run completes, for someone who can edit a private simulation that has none yet, and from the shown frame when
someone picks **Use as picture** in a replay. It draws all spatial panels and their layers. Runs without a spatial
panel use all available charts and value cards.

- **Upload.** `PUT /api/simulations/{id}/thumbnail`, for Editors (non-members `404`, Viewers `403`), the PNG as the
  raw body with `Content-Length` (`411` without). It is untrusted content served from the API's origin, so it must
  be a PNG of at most 256 KiB (`413` `too-large`): the PNG signature, an `IHDR` chunk first, 1 to 1280 pixels wide
  and 1 to 800 high, and an `IEND` chunk last; anything else is `400` `invalid-thumbnail`. It is stored as
  `simulations/{id}/thumbnail/{sha256}` under the simulation's data lock, the one it replaces is deleted, and the
  answer is `{url, sha256}`. Uploads are rate-limited (`429`) and need a person (an API key gets `403`
  `insufficient-scope`). `404` `feature-disabled` without object storage.
  `?expectedPublic=true|false` is the visibility the author saw: `409` `draft-conflict` when it is another by now.
- **Opening to everyone.** The API can't tell what a PNG shows, and it may be a draft. So a request that opens a
  simulation to everyone (publishing, publishing a checkpoint, or changing the visibility) keeps the thumbnail only
  when its `thumbnail` is the current one's sha256, which says that the author was shown it. Otherwise it is removed.
- **Serving.** `GET /api/simulations/{id}/thumbnail` is for everyone who can open the simulation; others receive `404`.
  Thumbnails use `Content-Type: image/png`, `X-Content-Type-Options: nosniff`,
  `Content-Security-Policy: default-src 'none'; sandbox`, `Cache-Control: private, no-cache` and
  `ETag: "<sha256>"` with `304` on `If-None-Match`.
- **Lifetime.** Deleting the simulation deletes it. A fork starts without one (its first run gives it one).


### Workspaces

People, Teams, roles, plans and usage are in Accounts. Chaox only lists what is in a workspace.

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/api/workspaces` | Signed in | The caller's workspaces with their role and plan |
| GET | `/api/workspaces/{slug}/files/usage` | Members | What its data files and recordings take and what was downloaded of them this month ([storage and downloads](#storage)): `{storedBytes, downloadedBytes, downloadsResetAt}` |
| POST | `/api/workspaces/{slug}/check` | Editors | [Server check](#server-checks) of source that isn't saved |
| POST, GET | `/api/workspaces/{slug}/runs` | Editors / Members | [Scratch runs](#scratch-runs): start one; list the workspace's runs (`?scratch=true`: scratch runs only) |
| POST, GET | `/api/workspaces/{slug}/sweeps` | Editors / Members | [Scratch sweeps](#sweeps-c15): start one; list the workspace's sweeps (`?scratch=true`: scratch sweeps only) |
| POST | `/api/workspaces/{slug}/ai/turns` | Editors | [Chaox AI](#ai-agent-api): a turn, as a server-sent event stream |
| GET, POST, DELETE | `/api/workspaces/{slug}/api-keys[/{id}]` | Members, signed in | [API keys](#api-keys) |
| GET | `/api/auth/me` | Signed in | The caller: `{id, sub, name}` |

---

## Runs API

A **run** is one execution of a simulation's Python code with recorded parameters, seed and runtime version, and
its C4 recording (`run.json`, `sim.py`, `metrics.csv`, `logs.jsonl`, optional `llm.jsonl`, `frames/NNNNNN.cxf.gz`) under
`runs/{runId}/` in object storage. Kinds:

| Kind | What | Metered |
|---|---|---|
| `quick` | A short server run: `Runs:Quick:TimeLimitSeconds` (60), `CpuMillicores` (1000), `MemoryMb` (1024), fixed. The create request waits for it | `cloud_cpu_seconds` |
| `batch` | A server run with the resources the caller asks for (time limit up to 60 minutes and the workspace's `max_run_minutes`). The create request answers at once | `cloud_cpu_seconds` |
| `browser` | A run that ran in the browser and whose recording was uploaded | no |

`origin` says who started it: `web` (the web app or this API), `mcp` (an agent through
[`/mcp`](#agents-on-a-chaox-server-mcp-and-api-keys-c13)) or `ai` (the in-app agent, in process). Runs belong to
their simulation's workspace. A quick or batch server run receives `publicationVerified: true` only when
it executes the exact source and files of a published version of a public simulation at submission, outside
a sweep. Send `version` as a number to select that release. Public lists, search, details, recordings and
exports require that verification, a matching published version, and a still-public simulation. A non-null
`simulationVersionId` alone proves none of these. Browser uploads, draft runs and all sweep
runs stay in the workspace even after publication. A **scratch run** has no simulation at all
([below](#scratch-runs)): it belongs to the workspace it was started in, and only that workspace's members read it.

| Method | Path | Access | Body → answer |
|---|---|---|---|
| POST | `/api/simulations/{id}/runs` | Editors | [`CreateRun`](#creating-a-server-run) → `201 Run` (ended) or `202 Run` (still going), `Location: /api/runs/{runId}` |
| POST | `/api/workspaces/{slug}/runs` | Editors of the workspace | A [scratch run](#scratch-runs): `CreateRun` with `source` required → as above |
| GET | `/api/workspaces/{slug}/runs?scratch&sweep&status&kind&origin&q&cursor&limit` | Members | The workspace's runs, newest first; `scratch=true` only its scratch runs → `200` a [page](#pages-of-a-list) of `Run`. Runs of [sweeps](#sweeps-c15) are left out; `sweep={sweepId}` lists that sweep's runs instead. [Filters](#run-list-filters) narrow it |
| GET | `/api/simulations/{id}/runs?sweep&status&kind&origin&q&cursor&limit` | Readers | The simulation's runs, newest first → `200` a [page](#pages-of-a-list) of `Run`. Non-members see only verified public runs. Runs of [sweeps](#sweeps-c15) are left out; `sweep={sweepId}` lists that sweep's runs instead. [Filters](#run-list-filters) narrow it |
| POST | `/api/simulations/{id}/runs/upload` | Editors | [A browser run's recording](#saving-a-browser-run) → `201 Run` |
| GET | `/api/runs/{runId}` | Readers | → `200 Run` |
| POST | `/api/runs/{runId}/cancel` | Editors | → `200 Run` as it is after; an ended run is returned as it ended |
| PATCH | `/api/runs/{runId}` | Editors | [`{name?, note?}`](#naming-a-run) → `200 Run` as it is after |
| DELETE | `/api/runs/{runId}` | Editors | Deletes an ended run and its recording → `204`. `409` `run-not-ended` for a run that hasn't ended; `503` `run-usage-not-settled` while its usage isn't reported; `503` `recording-not-deleted` when storage couldn't delete the recording (the run is kept; retry) |
| GET | `/api/runs/{runId}/files/{path}` | Readers, or anyone with a [signed link](#signed-file-links) | [A recording file](#recording-files) |
| GET | `/api/runs/{runId}/files/metrics.parquet` | Readers, or anyone with a [signed link](#signed-file-links) | [`metrics.csv` as Parquet](#metrics-as-parquet), generated on each request; rate-limited |
| GET | `/api/runs/{runId}/data?…&exp&sig` | Anyone with a [signed data link](#signed-file-links) | A run's metric rows or log entries, as `get_run_data` asked for them |
| POST | `/api/simulations/{id}/check`, `/api/workspaces/{slug}/check` | Editors | [Server check](#server-checks) → `200` C5 |
| POST | `/api/runs/{runId}/callback` | The cloudrunner ([signed](#callbacks)) | C10 RunStatus → `200` |
| POST | `/api/runs/{runId}/llm` | The cloudrunner ([signed](#request-authentication)) | A run's batch of model prompts → `200` results ([C18](#model-calls-from-runs-c18)) |

### Run

```json
{
  "id": "123e4567-e89b-12d3-a456-426614174000",
  "simulationId": "…",
  "simulationVersionId": "…",
  "publicationVerified": false,
  "workspaceId": "…",
  "createdByUserId": "…",
  "kind": "quick",
  "origin": "web",
  "status": "completed",
  "codeSha256": "9f2c…",
  "params": {"n": 30},
  "changes": null,
  "seed": 2840129935,
  "steps": 600,
  "dt": 0.02,
  "recordEvery": 1,
  "resources": {"cpuMillicores": 1000, "memoryMb": 1024, "timeLimitSeconds": 60},
  "stepsCompleted": 600,
  "summary": {"mean_height": 31.5},
  "error": null,
  "runtimeVersion": "0.3.0",
  "hasRecording": true,
  "createdAtUtc": "2026-11-02T10:00:00Z",
  "startedAtUtc": "2026-11-02T10:00:01Z",
  "completedAtUtc": "2026-11-02T10:00:05Z",
  "durationSeconds": 4,
  "expiresAtUtc": "2026-12-02T10:00:00Z",
  "llm": {"calls": 24, "inputTokens": 5210, "outputTokens": 960, "capped": false},
  "sweepId": null,
  "name": "Baseline, 30 agents",
  "note": null
}
```

| Field | Meaning |
|---|---|
| `status` | `queued`, `running`, `completed`, `time_limit`, `failed`, `canceled` or `error` ([Status Enums](#status-enums)) |
| `simulationId` | The simulation that ran (its code, or a draft of it in its context); `null` for a [scratch run](#scratch-runs) |
| `simulationVersionId` | The version whose source ran, when the code that ran was that version's at the time; `null` for other code |
| `codeSha256` | Lowercase hex sha256 of the source that ran (the recording's `sim.py`) |
| `params` | The values the caller gave; once the run has a recording, the defaults it used for the rest too |
| `changes` | [What changed while it went on](#changes-while-a-run-goes-on-c1): for a server run what the caller gave, for a browser run what its recording says; `null` when nothing did |
| `seed` | Always set: the caller's, else one the API chose |
| `steps`, `dt`, `recordEvery` | What the caller asked; `null` until the recording says what the simulation's settings chose |
| `resources` | Server runs only; `null` for browser runs |
| `stepsCompleted` | Steps done (when it ended, or as last reported) |
| `summary` | What `summary(sim)` returned (a JSON object), or `null` |
| `error` | `failed`: the C1 error (`{phase, message, line, step, source_line, traceback}`); `error`: `{message}`; else `null` |
| `runtimeVersion` | The `chaox` version that ran it, from its `run.json` |
| `hasRecording` | Its files can be fetched: it ended `completed`, `time_limit` or `failed` and recorded something |
| `startedAtUtc`, `completedAtUtc` | When it started (as reported, else as the API saw it) and when the API recorded its end |
| `durationSeconds` | How long it ran by the cloudrunner's (or browser's) clock |
| `expiresAtUtc` | When the retention sweeper deletes it (the workspace's `run_retention_days` when it was created); `null` keeps it |
| `llm` | The run's model calls ([C18](#model-calls-from-runs-c18)) so far, their input and output tokens, and `capped`: whether a batch was refused for the run's caps (`Ai:Llm:MaxCallsPerRun`, `MaxTokensPerRun`), so later calls got `cap` instead of an answer. On `GET /api/runs/{runId}` and in the run lists; `null` when it made none through this server and wasn't capped (an uploaded recording's own count is in its `run.json`) |
| `sweepId` | The [sweep](#sweeps-c15) that started it, when one did; else `null` |
| `name`, `note` | What the workspace's members [named the run and noted on it](#naming-a-run); `null` until someone writes one |

### Naming a run

`PATCH /api/runs/{runId}` with a JSON object of `name`, `note` or both, by an Editor of the run's workspace (as for
deleting it: `404` to non-members and to readers of a public run, `403` to Viewers). Each is trimmed; `null` or an
empty string removes it, and a field the body leaves out keeps its value. `name` is one line of at most 100
characters, `note` at most 2,000 (line breaks allowed, no other control characters); anything else, or another field,
is `400`. A run of any status can be named, a batch run while it runs too. The answer is the run as it is after
(`200 Run`). Names and notes are plain text: clients show them as text, never as HTML or Markdown.

### Run list filters

Both run lists take the same filters; each one given narrows the list (they combine with AND), and values of one
filter are alternatives (OR). Lists of values are comma-separated, or the parameter repeated.

| Parameter | Keeps |
|---|---|
| `status` | Runs with one of these statuses (`queued`, `running`, `completed`, `time_limit`, `failed`, `canceled`, `error`) |
| `kind` | Runs of one of these kinds (`quick`, `batch`, `browser`) |
| `origin` | Runs started from one of these (`web`, `mcp`, `ai`) |
| `q` | Runs whose `name` or `note` contains this text, case ignored (at most 100 characters; `%` and `_` are plain characters) |

An unknown value is `400` (validation errors naming the parameter). Filters apply on the server, before paging, so a
page is full of runs they keep. The web app's **Runs** offers them as status (running: `queued,running`; finished:
`completed,time_limit`; failed: `failed,error`; canceled), where from (browser: `kind=browser`; server, started by a
person: `kind=quick,batch&origin=web`; AI: `origin=ai`; MCP: `origin=mcp`) and a search.

### Creating a server run

`POST /api/simulations/{id}/runs`, `CreateRun` (every field optional; the body may be at most 1 MiB, `413` otherwise,
as for the check routes and scratch runs):

| Field | Rules |
|---|---|
| `kind` | `quick` (default) or `batch` |
| `version` | Simulation version number to run (default the current draft). Scratch runs have no version |
| `source` | Python source to run instead of the selected version's (the editor's unsaved code). Must be non-empty and at most 256 KiB |
| `params` | A JSON object of parameter values (numbers, booleans, text), at most 16 KB as JSON. Which names and values are valid is the runtime's call: a bad one makes the run `failed` (phase `params`) |
| `changes` | [New values of live parameters while it goes on](#changes-while-a-run-goes-on-c1): `[{"step", "params"}]`, `step` 1 to 1,000,000, at most 1,000 of them and 128 KB as JSON. Names and values are the runtime's call here too |
| `seed` | 0 to 2^32-1; default: random |
| `steps` | 1 to 1,000,000; default: the simulation's `cx.settings` |
| `dt` | A positive number; default: the simulation's `cx.settings` |
| `recordEvery` | 1 to 1,000,000; default: the runtime chooses (at most 2,000 frames) |
| `timeLimitSeconds` | Batch only: 1 to 3600 and at most the workspace's `max_run_minutes`; default `Runs:Batch:DefaultTimeLimitSeconds` (600), or `max_run_minutes` × 60 when that is less |
| `cpuMillicores` | Batch only: 100 to `Runs:Batch:MaxCpuMillicores` (4000); default 1000 |
| `memoryMb` | Batch only: 128 to `Runs:Batch:MaxMemoryMb` (8192); default 2048 |

Before the run is saved: the caller must be an Editor; the server must have a cloudrunner (`404`
`feature-disabled`); the workspace needs the `cloud` feature (`402` `feature-not-included`), a time limit within
`max_run_minutes` (`402` `limit-reached`; a `max_run_minutes` of 0 refuses every server run) and fewer than
`concurrent_cloud_runs` server runs that haven't ended
(`402` `limit-reached`; counted under a per-workspace lock, so runs started at once can't pass it); and the usage
meter must reserve the run's CPU for its whole time limit (`402` `usage-limit`, `403` `usage-forbidden`, `502`
`usage-rejected`, `503` `usage-unavailable`). Invalid fields are `400` (validation errors).

The run is then saved (`queued`) and sent to the cloudrunner, even if the client goes away meanwhile. A **quick**
run is waited for, up to
`Runs:Quick:WaitSeconds` (25): the answer is `201` with the run once it has ended (any end, including `error`
when the cloudrunner couldn't take it), else `202` with the run so far. A **batch** run answers `202` at once
(`201` if it already ended with an `error`). Either way, poll `GET /api/runs/{runId}` for the rest; runs end
within their time limit plus a few minutes.

**Usage.** A run is charged `cloud_cpu_seconds` for the CPU the user's code used: its CPU (in cores, as the
cloudrunner reported it, never more than it asked for) × the seconds it ran by the cloudrunner's clock, rounded
up, at least one second and at most its time limit. Charged ends:

| End | Charged |
|---|---|
| `completed`, `time_limit`, `failed` | Yes |
| `error` with `phase` `limit` (out of memory, a step that wouldn't stop at the time limit, an oversized recording) | Yes, for its reported run time |
| `error` with `phase` `code` (the code exited, killed itself or crashed, or removed its recording; chaox failing under it, exit 3, included) | Yes, for its reported run time |
| `canceled` after the run started | Yes, from its start to the cancel |
| `canceled` before it started | No |
| `error` of the infrastructure (never submitted, refused, lost, evicted, the cloudrunner failed, a broken image or the worker failing before the code started) | No |

What isn't charged has its reservation released. See [workspaces.md](workspaces.md#usage).

### Scratch runs

Code run in a workspace without a saved simulation: an agent's draft (`run_simulation` with only `code`), or a
script's. `POST /api/workspaces/{slug}/runs` takes the `CreateRun` body with `source` required (`400` without it)
and answers as `POST /api/simulations/{id}/runs` does. The run has `simulationId` and `simulationVersionId` `null`.

Everything else is as for any server run: the caller must be an Editor of the workspace (`404` for non-members,
`403` for Viewers), the workspace needs the `cloud` feature and its limits apply (`max_run_minutes`,
`concurrent_cloud_runs`), the usage meter reserves and settles `cloud_cpu_seconds`, the run expires after the
workspace's `run_retention_days`, and Editors cancel and delete it. Only members of its workspace (any role) read
it, list it and fetch its files. `GET /api/workspaces/{slug}/runs?scratch=true` lists them, newest first.

### Recording files

`GET /api/runs/{runId}/files/{path}`, for Readers of the run (or anyone with a [signed link](#signed-file-links)). `path` is exactly one of these (or `metrics.parquet`, which is [generated](#metrics-as-parquet)):

| Path | `Content-Type` |
|---|---|
| `run.json` | `application/json` |
| `sim.py` | `text/plain; charset=utf-8` |
| `metrics.csv` | `text/csv; charset=utf-8` |
| `logs.jsonl` | `application/x-ndjson` |
| `llm.jsonl` | `application/x-ndjson` (a run that called a model, C18) |
| `frames/NNNNNN.cxf.gz` (6 to 9 digits) | `application/gzip`, the gzip bytes as stored (no `Content-Encoding`: the player decompresses them) |

Anything else (other names, other case, `..`, encoded slashes, a trailing slash) is `404` without touching storage;
so is a file the recording doesn't have, a run without a recording (`hasRecording` false), and a run the caller
can't read. The body is streamed from object storage with `Content-Length`. Every file comes with
`Content-Security-Policy: default-src 'none'; sandbox`, `X-Content-Type-Options: nosniff`,
`Content-Disposition: attachment; filename="…"` and `Cache-Control: private, no-cache` to recheck access on each request. Before the response starts,
a missing recording object is `404` and a storage error is `503`. If storage fails after streaming begins,
the API aborts the response. Discard incomplete downloads and retry.

The player fetches `run.json` first, then the frame chunks it lists (`frames.chunks[].file`), `metrics.csv` and
`logs.jsonl` as it needs them. For lazy replay, the host also accepts requests for `sim.py`.
The sandboxed player page cannot request `llm.jsonl` or generated `metrics.parquet` over that
channel. Authorized API clients can fetch those files directly.

### Metrics as Parquet

`GET /api/runs/{runId}/files/metrics.parquet` (C17) answers the run's `metrics.csv` as an Apache Parquet file,
generated from the stored CSV on each request. It is never stored: an object of that name in storage is never
served, and an upload that includes one is refused like any other file that isn't a recording file
(`400 invalid-recording`).

| Column | Type | |
|---|---|---|
| `step` | int64, required | As in metrics.csv |
| `t` | double, required | |
| `name` | string (UTF-8), required, dictionary-encoded | The metric |
| `value` | double, optional | `null` where the CSV has no value (a `None` or a non-finite number) |

The long format of the CSV, one row per metric per step and in its order, Snappy-compressed (pandas, Polars, DuckDB
and Arrow read it as it is). Rows the CSV reader can't read, or without a time, are skipped. The CSV is converted as
it streams from storage, 100,000 rows to a row group, so the API holds one row group at a time whatever the run's
size; the answer has no `Content-Length`. A failure after the first bytes ends the response early, so a client never
takes a partial file for a whole one.

Access, [signed links](#signed-file-links) (a link signs `metrics.parquet`; one for `metrics.csv` doesn't serve it)
and headers are those of the [recording files](#recording-files), with `Content-Type:
application/vnd.apache.parquet` and `filename="metrics.parquet"`. A run without a recording or without
`metrics.csv` is `404`, and a storage failure is `503`. Converting costs work, so this route and the
[signed data links](#signed-file-links) together take 30 requests a minute and two at once per person, or per address
without sign-in; more get `429`. `get_run_data` stays CSV and JSON.

Both skip what no run writes: a row with a field of more than 65,536 characters or a name of more than 200, and a line of
the log of more than 65,536. A log message is cut to 2,000 characters.

### Signed file links

A signed link serves one thing to anyone holding it, without credentials, for 15 minutes. The MCP tools hand them out,
because a client's inline player has no credentials.

| Link | Comes from | Serves |
|---|---|---|
| `/api/runs/{runId}/files/{path}` | `RunResult.recording.files` | One recording file |
| `/api/runs/{runId}/data?what&names&every&format&max_rows` | `get_run_data`'s `download_url`, over 256 KB | The rows the tool was asked for |
| `/api/sweeps/{sweepId}/results?format=csv&aggregate=run` | `sweep`'s `results_url` | The [results](#sweep-results) as CSV |
| `/api/simulations/{simulationId}/data/{name}?version&sha256` | `get_data_file`'s `download_url` | One [data file](#on-the-server-the-api) of one version |

- The address ends with `exp={unix seconds}&sig={signature}`. `sig` signs the path and the query before it, exactly as they
  were written, with `App:SigningSecret` ([shared settings](shared-settings.md)). Any other change to the address breaks
  the link.
- A wrong or expired link is `403` with `type` `invalid-file-link`. Ask for a new one (`get_run` gives fresh ones). A path
  that isn't a recording file is `404` as before.
- Signed answers add `Access-Control-Allow-Origin: *` and keep every other header above (`nosniff`, the sandbox
  CSP, `attachment`). Unsigned access is unchanged and gets no wildcard CORS.
- Links are bearer credentials until they expire. The bundled nginx logs these paths without their query string;
  a proxy of your own should too (the API itself logs no request URLs unless `Microsoft.AspNetCore` logging is raised
  to `Information`).

`GET /api/runs/{runId}/data` works through such a link only. `what` is `metrics` or `logs`, `names` the metric names, escaped,
comma-separated and sorted, and `format` `csv` or `json`. The rows are read from the recording and streamed when the link is
used, as an attachment (`metrics.csv`, `logs.json`, ...). In CSV, a name or message that would start a spreadsheet formula
(`= + - @`, tab, carriage return) gets a leading `'`. Nothing is written. It shares its rate limit with
`metrics.parquet`.

### Secret links

A secret link lets anyone who has it see one draft, run or sweep of a simulation, without an account, until an editor
switches it off. It lets nobody change, copy or start anything.

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/api/simulations/{id}/links` | Editors | Its links, newest first |
| POST | `/api/simulations/{id}/links` | Editors | The link to the draft (`{}`), or to one run or sweep of the simulation (`{runId}` or `{sweepId}`). The one there is, else a new one |
| DELETE | `/api/simulations/{id}/links/{linkId}` | Editors | Switches it off (`204`). Its address never works again |
| GET | `/api/shared` | Anyone with a link | What it opens: `{kind, simulation: {id, name}, runId, sweepId, class}`, or `404`. `class` is `null`, or `{name, simulationId, versionId}` for a copy from a [class](#classes): what it hands out |

A link is `{id, kind, url, createdAtUtc, runId, sweepId, name, itemCreatedAtUtc, runs}`: `kind` is `draft`, `run` or `sweep`,
`name` the run's, `itemCreatedAtUtc` when the run or sweep was created and `runs` how many the sweep has. On a copy from a
[class](#classes) there is also one of the `kind` `class`, with the class's `name` and `url` `null`. Switching that off is
leaving the class. API keys can't use these routes.

- **The address** is `{App:PublicUrl}/shared#{key}`. The key is the link's ID and a signature with `App:SigningSecret`
  ([shared settings](shared-settings.md)). It is in the fragment, which browsers send to no server, so it reaches no log.
- **The page** sends the key with its requests, as `X-Chaox-Link`. The usual `GET` routes then answer for that one thing:

| Link to | Opens |
|---|---|
| The draft | The simulation with its draft as the only version, that version and its data files, as they are now |
| A run | The run and its recording, with the code that ran |
| A sweep | The sweep, its results, its runs and their recordings |

- Everything else stays `404`: the simulation behind a run or a sweep, its other versions, runs and sweeps, and a private
  simulation's thumbnail. Signing in adds what the person may see anyway.
- Making a link needs a [handle](workspaces.md#handles-and-profiles) (`409` `handle-needed`). Links answer `404` while a
  moderator hides the simulation or its maker. A block between two people doesn't change them: everyone who has a link sees the
  same.
- A link goes with what it opens. While the simulation is on the [Deleted list](#deleted-simulations) its links answer `404`,
  and restoring it makes them work again. Changing who can open the simulation doesn't switch them off.
- **In a readme** the web app shows a link to a run or a sweep in place when it is alone on its line:
  `[label]({App:PublicUrl}/shared?metric={name}#{key})`. Runs of one paragraph play together, `metric` (optional) is what the
  chart shows first, and the page asks for each one with its own key only. One that is switched off or deleted is named as
  not available. Every other link, one to a draft too, stays a link. The API stores the readme as it is written.

### Classes

A class hands a simulation out: everyone who opens its address takes a copy of their own, and the people who can edit the
simulation can open those copies.

| Method | Path | Access | Answer |
|---|---|---|---|
| GET | `/api/simulations/{id}/classes` | Editors | Its classes, newest first: `[{id, name, url, versionId, versionNumber, copies, closed, createdAtUtc}]` |
| POST | `/api/simulations/{id}/classes` | Editors | `{name, expectedRevision?}` → the class. `name` has 1 to 100 characters. With another draft than `expectedRevision` it is `409` `draft-conflict`. `X-Chaox-Revision` is the draft's revision after it |
| PATCH | `/api/simulations/{id}/classes/{classId}` | Editors | `{closed}` stops new copies, or lets people take them again → `204` |
| DELETE | `/api/simulations/{id}/classes/{classId}` | Editors | Ends the class → `204` |
| GET | `/api/simulations/{id}/classes/{classId}/copies` | Editors | `{items: [{id, simulationId, student, url, joinedAtUtc, savedAtUtc}], nextCursor}`, the last one taken first. `student` is a [profile](#profiles-and-reports) |
| DELETE | `/api/simulations/{id}/classes/{classId}/copies/{copyId}` | Editors | Takes a copy (its `id` in the list) out of the class → `204` |
| GET | `/api/class` | Anyone with the class's address | `{name, simulation, description, by, closed, copyId, room}`, or `404`. `copyId` is the caller's copy, when they took one, and `room` whether their Personal workspace has room for one (`null` without sign-in) |
| POST | `/api/class/copy` | The same, signed in | Takes a copy → `{copyId}`, or the one they have in this class |

- **What it hands out** is the draft's code and data files as they are saved when the class is made. They stay as a version of
  the simulation, a private checkpoint unless the last version has the same already. The readme is the one of the moment when
  somebody takes a copy.
- **The address** is `{App:PublicUrl}/class#{key}`, with a key like that of a [secret link](#secret-links), sent as
  `X-Chaox-Link` too. It shows the simulation's name and description and opens nothing else.
- **A copy** is a private simulation in the Personal workspace of whoever took it, and counts there like any other
  (`402` `limit-reached`). Its `class` in `GET /api/simulations/{id}` is the class's name, for its owner alone. Runs and sweeps
  of it stay theirs.
- **Who opens the copies:** a copy's `url` is a secret link to its draft that works only for somebody who is signed in and can
  edit the class's simulation at that moment. They see the draft as it is saved, with its files and comments, and can comment.
- **It ends**, and the copy is its owner's alone, when they leave the class or an editor takes the copy out, when the class or
  its simulation is deleted, and with the account or the workspace of either side. While the simulation is on the
  [Deleted list](#deleted-simulations) or hidden by a moderator, neither the class nor the copies' links work.
- Making a class and taking a copy need a [handle](workspaces.md#handles-and-profiles) (`409` `handle-needed`). Between two
  who blocked each other the class's address is `404`, and so is the copy.
- A class takes no copy while it is closed or has 500 (`409`), and a simulation has at most 50 classes. API keys and assistants
  can't use these routes or open somebody's copy.

### Comments

A draft, a run and a sweep each have their own comments, for the members of the workspace and for whoever has the
[secret link](#secret-links) to exactly that one (`X-Chaox-Link`). For everyone else they are `404`, also where the simulation
or the run is public. A sweep's link doesn't open the comments on its runs.

| Method | Path | Access | Answer |
|---|---|---|---|
| GET | `/api/simulations/{id}/comments`, `/api/runs/{id}/comments`, `/api/sweeps/{id}/comments` | Members, or anyone with the link | `{items: [comment], nextCursor}`, newest first. The first are those on the draft |
| POST | the same | The same, signed in | `{text, step?}` → the comment. `text` is plain text of up to 1,000 characters, and `step` is for a run only |
| GET | `/api/comments` | Signed in | Everything the caller commented: `{items: [{id, on, simulation, url, text, step, createdAt, hidden}], nextCursor}`. `on` is `draft`, `run` or `sweep`. `simulation` (its name) and `url` are `null` once the caller can't open it any more |
| DELETE | `/api/comments/{commentId}` | Its author, or an editor of the simulation | Gone for good → `204` |

A comment is `{id, author, text, step, createdAt, mine, canDelete, hidden}`, with the author's [profile](#profiles-and-reports).
Its `handle` is `null` when they have no page here.

- Commenting needs a [handle](workspaces.md#handles-and-profiles) (`409` `handle-needed`). Somebody whom a moderator hid can't
  comment (`403` `profile-hidden`), and neither can somebody who is blocked by, or blocks, the maker of what a link opens (`403`).
- Nobody gets the comments of people they blocked or who blocked them. Only editors of the simulation do, to be able to delete
  them. A comment that a moderator hid is there only for its author, with `hidden`.
- A comment goes with what it is about and with its author's account. One person can post 15 in a minute.
- API keys and assistants can't use these routes. A copy or an export of a simulation has no comments.

#### Notifications

Whoever made the simulation, run or sweep hears of a comment, for a copy from a [class](#classes) whoever made the class too, and so do the last 50 people who commented there before, while
they can open it and neither of the two blocked the other.

| Method | Path | Access | Answer |
|---|---|---|---|
| GET | `/api/notifications?unread&cursor&limit` | Signed in | `{items: [{id, text, by, quote, url, createdAt, readAt}], nextCursor}`, newest first |
| GET | `/api/notifications/count` | Signed in | `{count}`: how many came since the person last had the list open |
| POST | `/api/notifications/seen` | Signed in | They have it open → `204` |
| POST | `/api/notifications/read` | Signed in | `{ids?}` marks these read, or all of them → `204` |

What somebody hasn't seen after ten minutes goes to Accounts for one email about all of it. API keys and assistants can't use these
routes.

### Profiles and reports

Everyone has one profile for all apps, kept in Accounts, and so has a Team
([Handles and profiles](workspaces.md#handles-and-profiles)). Chaox keeps a copy of those it shows. A profile is
`{id, kind, handle, name, picture}`: `kind` is `person`, `team` or `agent`, `id` the one it has in Accounts.

| Method | Path | Access | Answer |
|---|---|---|---|
| GET | `/api/profiles/me` | Signed in | `{needsHandle, profile}`: whether the person has to choose a handle first |
| GET | `/api/profiles/{handle}` | Anyone | `{id, kind, handle, name, picture, bio, links, team, followers, following, youFollow, hidden, editUrl}`, for whoever has something public here. A handle they had before leads to them too |
| GET | `/api/profiles/{handle}/followers`, `/following` | Anyone | `{items: [profile], nextCursor}`, the newest first |
| PUT, DELETE | `/api/profiles/{handle}/follow`, `/block` | Signed in | The person follows or blocks, or no longer does, in every app → `204` |
| GET | `/api/pictures/{id}` | Anyone | A profile's picture |
| POST | `/api/reports` | Signed in | `{kind, id, category, reason?}` reports a `simulation`, a `comment` (`id`) or a `profile` to the moderators → `204`; `404` for what the person can't see. `category` is `spam`, `harassment`, `unsafe`, `illegal`, `copyright`, `impersonation`, `malware` or `other`, and `other` needs a reason, which has up to 1,000 characters |

A report sends Accounts a copy of what the person sees: the name, description, readme, notes and code of the latest published
version, or of the draft that their secret link opens, with the picture. From a link to a run or a sweep it sends the
simulation's name and the kind of shared item. A comment report includes the visible text and whether it concerns
a draft, a run or a sweep. Report context omits run and sweep IDs, shared link tokens and private outputs. Reports
recheck the reader's access to the conversation and comment. API keys and assistants cannot use these routes.

### Email when a run ends

A member of the workspace, Viewers too, can ask for one email when a server run or a sweep ends. It is each person's own
choice, so what a run or a sweep answers doesn't show it.

| Method | Path | Access | Answer |
|---|---|---|---|
| GET | `/api/end-notices` | Signed in | What the caller asked for: `{runIds: [...], sweepIds: [...]}` |
| PUT | `/api/runs/{runId}/end-notice`, `/api/sweeps/{sweepId}/end-notice` | Members | → `204`, also when they had asked. `409` when it has already ended |
| DELETE | the same | Signed in | Changed their mind → `204` |

A sweep has ended once all its runs are in. The API then hands the email to Accounts, which knows the address and whether the
person wants such emails, and forgets that they asked. This can take half a minute. Before that it asks Accounts for the
person's workspaces. Someone who can't open the run any more gets no email, nor does anyone for a deleted simulation. While
Accounts is away the emails wait. Whoever cancels a run or sweep gets none about it. API keys and assistants can't use these
routes, and neither the public nor a secret link can.

### Saving a browser run

`POST /api/simulations/{id}/runs/upload`, for Editors, saves a run that ran in the browser so a share link replays
it without running it again. Not metered. The body is `multipart/form-data` with one **file part per recording
file**, whose form field **name** is the file's C4 path (`run.json`, `sim.py`, `metrics.csv`, `logs.jsonl`,
optional `llm.jsonl` or a frame chunk such as `frames/000000.cxf.gz`). The API ignores the part's filename.

```text
POST /api/simulations/{id}/runs/upload
Content-Type: multipart/form-data; boundary=…

--…
Content-Disposition: form-data; name="run.json"; filename="run.json"
…
--…
Content-Disposition: form-data; name="frames/000000.cxf.gz"; filename="000000.cxf.gz"
…
```

Who may save is decided before the body is read: a non-member gets `404` and a Viewer `403` whatever they send,
and without object storage the answer is `404` `feature-disabled`. Then checks, in order (each refusal is `400` `invalid-recording`
with a `detail` saying what is wrong, and stores nothing):

- the files together are at most `Runs:Upload:MaxMegabytes` (30 MiB by default; `413` `recording-too-large`
  with `maxBytes`), with at most 200 frame chunks (a run's 2,000 frames make about 20 chunks of 100; the runtime
  starts one early only past ~8 MB), so at most 204 files;
- every name is one of the paths above, sent once, and there are no plain form values;
- `run.json` (at most 1 MiB) and `sim.py` (at most 256 KiB, UTF-8) are there;
- `run.json` is a JSON object with `"format": "chaox-run/1"`, a `status` of `completed`, `time_limit` or `failed`,
  a `code_sha256` equal to the sha256 of the uploaded `sim.py`, a `seed` from 0 to 2^32-1, `params` that are an
  object of numbers, booleans and text, and `changes`, when it has them, by the rules of a server run's;
- every file `run.json` lists (`frames.chunks[].file`, `metrics.file`, `logs.file`) was sent, and every file sent
  is `run.json`, `sim.py` or listed;
- every frame chunk starts with the gzip magic bytes.

Frame contents and metric rows are not parsed. The files are stored under `runs/{runId}/` and the run is recorded
as `kind` `browser`, `origin` `web`, with `status`, `steps`, `dt`, `recordEvery`, `stepsCompleted`, `startedAtUtc`,
`durationSeconds`, `summary`, `error` and `runtimeVersion` from `run.json`. It is subject to the workspace's
`run_retention_days` like server runs. Without object storage the endpoint answers `404`
`feature-disabled`. A person may upload 30 a minute, two at once (`429`).

### Server checks

Load a simulation, run `setup` and one step on the server, and get the C5 result: errors with line numbers, the
parameter schema, the channels and the step time. Checks aren't metered, need no workspace feature, and are
rate-limited per user (the `expensive` limit: 30 requests a minute across checks and run creation).

| Route | Body |
|---|---|
| `POST /api/simulations/{id}/check` | `{source?, params?, seed?, expectedRevision?, expectedFiles?}` checks `source` or the current version's saved code when omitted |
| `POST /api/workspaces/{slug}/check` | `{source, params?, seed?}`: checks source that isn't saved anywhere |

On the simulation route, `expectedRevision` (a string) and `expectedFiles` (the complete map of names to
SHA-256 digests) must match the loaded draft when supplied. A mismatch returns `409 draft-conflict` before
dispatch. A check of unsaved `source` can send just `expectedFiles` to guard its data inputs.

`source` follows the source rules, `params` the run rules, `seed` 0 to 2^32-1. The answer is `200` with the C5
result as the runtime returned it, `ok` saying whether there were errors:

```json
{"ok": false,
 "problems": [{"severity": "error", "message": "NameError: name 'np' is not defined", "line": 12, "phase": "setup"}],
 "params": [{"name": "n", "kind": "integer", "default": 30, "min": 1, "max": 500}],
 "settings": {"steps": 600, "dt": 0.02}, "seed": 0, "channels": {"order": [], "items": {}},
 "setup_seconds": 0.01, "step_seconds": 0.002, "summary": {}, "logs": []}
```

A check that runs past the cloudrunner's limit is still `200`: `{"ok": false, "problems": [{"severity": "error",
"message": "The check took too long…", "phase": "limit"}], "timedOut": true}`. That limit counts from when the
check started: time its pod spent waiting for a node doesn't count. `503` with `code` `checks-busy`
(`Retry-After: 5`) when there was no place for the check within 30 seconds, `check-not-started` (`Retry-After: 30`)
when it couldn't start the check in time (the code never ran), `cloud-runner-unavailable` when it fails or can't be
reached, and "Server runs are disabled" without a cloudrunner.

Nobody can keep other people's checks from running. One person has at most two of the cloudrunner's places at once
(`MAX_CONCURRENT_CHECKS`; one, with fewer than three), as many more of their checks wait, and a place that becomes free goes to who has the fewest
checks running. One person's checks may run for 10 minutes in an hour (`CHECK_MINUTES_PER_HOUR`), which come back evenly
over the hour: `429` with `code` `check-time-used` and `Retry-After` after that. Static checks have places of their own
and don't count.

When the simulation route checks the current version's saved source (no `source`, or the same text), the result's
`params` (when it has them) become the version's `paramsSchema`, and its `chaox` (the runtime version, when the
result carries it) its `runtimeVersion`. The same draft, code and file digests must still be current when the
check finishes. A check cannot replace the schema of a locked version.

### Sweeps (C15)

A **sweep** runs a simulation's code over a grid or a random sample of parameter values, or searches them for the best
ones, each point with several seeds, as ordinary server runs, and keeps the table of what they did. Its runs carry the sweep's id; they are listed,
read, metered, limited and kept like any run, with the sweep's origin.

| Method | Path | Access | Body → answer |
|---|---|---|---|
| POST | `/api/simulations/{id}/sweeps` | Editors | The spec, plus `source?` (code to sweep instead of the version's, as for runs) and `version?` → `201 Sweep`, `Location: /api/sweeps/{sweepId}` |
| POST | `/api/workspaces/{slug}/sweeps` | Editors of the workspace | A **scratch sweep**: the spec plus `source` (required) → as above |
| GET | `/api/simulations/{id}/sweeps?cursor&limit` | Readers | The simulation's sweeps, newest first → `200` a [page](#pages-of-a-list) of `Sweep`; non-members see an empty list on public releases |
| GET | `/api/workspaces/{slug}/sweeps?scratch&cursor&limit` | Members | The workspace's sweeps, newest first; `scratch=true` only its scratch sweeps → `200` a [page](#pages-of-a-list) of `Sweep` |
| GET | `/api/sweeps/{sweepId}` | Members | → `200 Sweep` |
| GET | `/api/sweeps/{sweepId}/inputs.zip` | Editors, not keys | Private download of verified inputs, `200 application/zip`. No signed links. Its data files count as [downloaded](#storage). 10 a minute, one at a time. `409 sweep-inputs-unverified` for an unknown manifest or code mismatch, `503` if storage is unavailable or a file cannot be verified |
| GET | `/api/sweeps/{sweepId}/results?format&aggregate` | Members, or anyone with a signed link | [Results](#sweep-results) |
| POST | `/api/sweeps/{sweepId}/cancel` | Editors | No more runs start; its runs going are canceled → `200 Sweep`. A sweep that ended keeps its status (its runs still going are canceled). `503` `run-not-stopped` when a run couldn't be stopped: the sweep stays canceled; retry |
| DELETE | `/api/sweeps/{sweepId}` | Editors | The sweep is gone for everyone at once → `204`. Its runs going are canceled, and its runs (records and recordings) and results erased, in the background, again and again until everything is gone |

All sweeps and their runs belong to the workspace, even if the simulation is public or the code matches a release.
Only workspace members can open them or request signed results links. Creating a sweep is rate-limited like starting runs (`expensive`).

**The spec.** The body's fields (camelCase; the `sweep` tool takes the same with `sample_seed`). Unknown fields are
refused (`400`), so a mistyped one isn't silently ignored.

| Field | Rules |
|---|---|
| `axes` | Required: 1 to 16 parameters, each a list of 1 to 1,000 values (numbers, booleans, text) or a range `{from, to, count?, log?}`. Every value must fit the parameter's declaration (kind, `min`, `max`, `options`); a boolean or a choice parameter takes a list. A grid range needs `count` (1 to 1,000): values evenly spaced from `from` to `to`, or geometrically with `log` (`from` and `to` above 0), rounded to 12 significant digits; an integer parameter's are rounded half away from zero and repeats dropped (`{from: 1, to: 3, count: 10}` is 1, 2, 3) |
| `mode` | `grid` (default): every combination of the axes, the first axis varying slowest. `random`: `samples` points, each axis drawn independently: a list's values with equal chance, a range uniformly (log-uniformly with `log`; an integer range's whole numbers with equal chance). `search`: `samples` points, each round of them chosen from how the ones before did ([Searches](#searches)) |
| `samples` | `random` and `search`, required: 1 to 100,000 |
| `sampleSeed` | `random` and `search`: 0 to 2^32-1, the draw's seed (SplitMix64; the local server draws the same points); chosen when left out, and recorded |
| `goal` | `search` only, required: `{metric, aim?}`. `metric` is a number of the run's result (`infected error`, `peak.day` for a nested one), else a metric's last value. `aim` is `lowest` (default), `highest`, or the number to come near |
| `seeds` | A count k, 1 to 1,000 (seeds 1 to k; default 1), or a list of 1 to 1,000 distinct seeds (0 to 2^32-1) |
| `params` | Values of parameters that aren't swept, checked like axis values; the rest take their defaults |
| `steps`, `dt` | As for runs; every run gets them |
| `kind` | `quick` (default) or `batch`, for every run; batch also takes `timeLimitSeconds`, `cpuMillicores` and `memoryMb`, as runs do |
| `metrics` | 1 to 64 metric names whose last values the results hold; default every metric a run records (at most 64) |

Run `i` of a sweep is point `i % points` with seed `seeds[i / points]` (integer division): every point's first seed
runs before any second seed. In a search it is point `i / seeds` with seed `seeds[i % seeds]`: a point's runs are next to
each other. The total, points × seeds, may be at most the workspace's `max_sweep_runs`
([workspaces.md](workspaces.md#plans); `402` `limit-reached`) and the server's `Runs:Sweeps:MaxRuns` (`400`).
Before the sweep is saved, its parameters are read: the version's stored schema for its own code, else a
[server check](#server-checks) of the code (code that doesn't load, or declares parameters the runtime refuses, is
`400` on `source`). The server must run code (`404` `feature-disabled`), the workspace needs `cloud`
(`402` `feature-not-included`) and the runs' time limit must fit `max_run_minutes` (`402` `limit-reached`). Invalid
fields are `400` with each field named (`axes.beta`, `seeds`). Nothing is reserved for the sweep itself.

`Sweep`:

```json
{
  "id": "…", "simulationId": "…", "simulationVersionId": "…", "workspaceId": "…", "createdByUserId": "…",
  "origin": "web", "kind": "quick", "status": "running", "codeSha256": "9f2c…", "inputsPinned": true,
  "spec": {"axes": {"beta": [0.1, 0.2, 0.3], "n": [100, 215, 464, 1000]}, "mode": "grid", "seeds": [1, 2, 3],
           "params": {"recovery": 0.05}, "steps": 500, "kind": "quick", "metrics": ["infected"], "points": 12},
  "total": 36, "done": 10, "failed": 1, "running": 4, "error": null,
  "createdAtUtc": "…", "startedAtUtc": "…", "completedAtUtc": null, "expiresAtUtc": "…"
}
```

| Field | Meaning |
|---|---|
| `spec` | The spec as resolved: grid ranges as the values they made, `seeds` as a list, the ranges of a random sweep or a search (`integer: true` for integer parameters) with `samples` and its `sampleSeed`, a search's `goal` with its `aim` and its `round` (the points of a round), and `points` |
| `simulationVersionId` | The version whose code it sweeps when the code was that version's; `null` for other code and scratch sweeps (`simulationId` `null` too) |
| `inputsPinned` | Whether the original source and complete input manifest can be identified. The export and each worker separately verify the bytes |
| `total`, `done`, `failed`, `running` | Runs in all; runs that ended (failed ones included, so progress is `done / total`); of those, the ones without a result (`failed`, `error`, `canceled`); runs going now |
| `status` | [Sweep status](#sweep-status) |
| `error` | Why it ended early: `{"message", "code"}` (`code` `usage-limit`, `usage-forbidden`, `usage-rejected`, `limit-reached` when the [storage](#storage) is full, `no-goal` for `partial`; `no-results`, `forbidden`, `not-found`, `limit-reached`, `feature-not-included`, ... for `failed`); else `null` |
| `expiresAtUtc` | When the retention sweeper deletes it with its remaining runs: `run_retention_days` from its creation, as for a run |

#### Searches

A search is differential evolution in rounds, the same in the server and in the `chaox` package, so both try the same
points for the same results.

- A round has `2 × axes + 4` points, at least 8 and at most 32 (`spec.round`). The first round spreads over the axes:
  each range is cut into as many equal parts as the round has points, and each part is used once. After that each point
  starts from one of the best so far, moves towards the best of all and by the difference of two others, and takes its
  place when it did at least as well.
- A point is as good as its goal's number: the average over **all** its seeds. When one of its runs failed, was stopped,
  hit its time limit or has no such number, the point has none and counts as the worst. A run that `done()` ended early
  counts: it completed.
- A round starts once every run of the rounds before has ended and is recorded. Its points follow from the spec and
  those results alone, and are worked out again wherever they are needed. So what a stored spec tries never changes:
  a better method would be another `mode`.
- When no point has the number after a round, the search ends `partial` with `no-goal` and a message that names the
  numbers the runs did give (or `failed` with `no-results` when no run has a result). A usage limit ends it `partial`
  like any sweep. Its results so far, and the best of them, stay.

**Input snapshot.** After validation, a simulation sweep rechecks the selected version, source and file list
under the simulation data lock. A conflict returns `409 sweep-inputs-changed`. The sweep and its immutable
manifest of names, lengths and hashes are saved together. An empty manifest has a digest too. All children
use that snapshot, including runs of an explicit source override. A scratch sweep never has files. When the source
or the manifest can't be verified, the scheduler keeps the results so far and stops before the next run with
`sweep-inputs-unverified` (failed before any runs, partial otherwise).

The ZIP contains `sim.py`, `spec.json`, `data/{name}` for each C16 file and `manifest.json` with
`format: 1`, `sweepId`, `codeSha256`, `specSha256` and `files: [{name, size, sha256}]`. It contains no
storage URLs or service credentials. Untrusted user content may itself contain sensitive values.

**The scheduler.** A background service on every API replica (each sweep worked on by one at a time, under a lease;
a run's index is unique in its sweep) starts a sweep's runs every
`Runs:Sweeps:SchedulerIntervalSeconds` and when one of its runs ends. Runs are started as the person who created the
sweep, through run creation, so every check applies to each one, and each counts towards `concurrent_cloud_runs`.
The scheduler saves each child and advances the sweep's next index atomically before dispatch. If a cancellation
or deletion wins the race while usage is being reserved, the server releases the reservation and skips dispatch.
Under a `concurrent_cloud_runs` limit of 2 or more, sweeps leave one slot free for interactive runs.
The scheduler fills the least busy eligible sweeps first and rotates tied allocations as it admits runs.
Each sweep has at most `Runs:Sweeps:MaxConcurrentRuns` runs going. When the usage meter
refuses a run (`usage-limit`, `usage-forbidden`, `usage-rejected`) or the [storage](#storage) is full (`limit-reached`), the sweep ends `partial`: no more runs start, and
the runs going finish and are recorded. A refusal that can't pass (the creator can no longer run code there, the plan
lost `cloud`, the simulation is gone) ends it `failed`; one that may (no free slot after all, `usage-unavailable`, the
cloudrunner busy) is tried again. A sweep ends `completed` once every run has ended and at least one has a result,
else `failed` (`no-results`, naming a run to open; the MCP tools add that `get_run` reads it).

**Usage and retention.** Each run is metered as an ordinary server run (`cloud_cpu_seconds`). A sweep is deleted with
its simulation, and when it expires (with its runs that are left, each still after its usage is settled).
The retention worker checks up to 50 expired sweeps per pass. It continues past blocked deletions and retries
them after scanning the other sweeps that were already expired when the scan began.

#### Sweep results

`GET /api/sweeps/{sweepId}/results?format=json|csv&aggregate=run|point` (defaults `json`, `run`), built from the
sweep's runs as they are now. A run that ended is recorded with its numbers: each number of its `summary` as
`summary.key` (nested objects' keys joined with dots, at most 100; booleans, text and lists left out) and the last
value of each metric in `metrics` and of a search's goal (`null` when it was). The value columns are a search's goal and
the spec's metrics first, then the summary numbers, then other metrics, each group sorted (at most 200).

| `aggregate` | JSON | CSV |
|---|---|---|
| `run` | `{"columns": [...], "rows": [{"point", "seed", "status", "runId", "params", "values"}]}`: every run started, by index; one that hasn't ended has its status (`queued`, `running`) and `values` `{}`. A search adds `"goals"`: the goal's number of each point chosen so far, by point, or `null` | `results.csv`: `point,seed,status,run_id`, a column per swept parameter, then the value columns |
| `point` | `{"columns": [...], "points": [{"point", "params", "n", "metrics": {column: {"n", "mean", "std", "min", "max"}}}]}`: every point. A search's have `goal` too (a number or `null`), and come best first | `points.csv`: `point,n`, the swept parameters, then `{column}.mean`, `.std`, `.min`, `.max` |

JSON and CSV keep summary paths distinct by escaping literal backslashes and dots within each key with a
backslash. Metrics beginning with `summary.` or `metric.` receive an extra `metric.` prefix. CSV labels keep the standard
columns first, then parameters, then outcomes. On collision after spreadsheet escaping, prepend `param.`
to a parameter or `value.` to an outcome until unique. For example the model parameter `n` becomes
`param.n` beside the point’s sample count `n`.

`params` are the point's swept values (fixed values are in `spec.params`). Run rows may also include
`horizon` with `steps`, `stepsCompleted` and `dt`, and completed rows include `eligibility`. The server computes
eligibility across the entire experiment before applying any response limit.

- `common` counts completed runs that reached the planned step count with the same step count and time step
  across the sweep and matching any explicit `steps` and `dt`.
- `short` means the planned endpoint was not reached or disagreed with the spec. `unknown` means missing or
  unverifiable metadata. `mixed` indicates incompatible full endpoints. All three are excluded.

Point `n` counts eligible runs. Each column's own `n` counts finite values. Sample standard deviation is `null`
below two values, and all statistics are `null` for zero values. Point `coverage` contains `completed`,
`time_limit`, `excluded` (completed plus timed out minus eligible), and `horizon` (`common`, `mixed` or
`unknown`). Run counts, raw CSV rows, billing and lifecycle statuses include partial observations. Point CSVs leave
undefined standard deviations blank.

CSV is an attachment
(`sweep-{id}-results.csv`, `-points.csv`, `text/csv; charset=utf-8`) with `Content-Security-Policy: default-src
'none'; sandbox`; a text cell that would start a spreadsheet formula (`= + - @`, tab, carriage return) gets a leading
`'`. The scheduler also writes both tables to `sweeps/{sweepId}/` (at most every 30 seconds while the sweep goes, and
once it is over). Both formats are written a row at a time as the response goes (no `Content-Length`), so a large
sweep's results start at once and are never held whole. Invalid `format` or `aggregate` is `400`. The route is
rate-limited like the other expensive routes.

The `sweep` tool's `results_url` is a [signed link](#signed-file-links) to the CSV.

---

## Recordings, frames and checks (C3, C4, C5)

The `chaox` package (`runtime/`) writes these formats and `@chaox/player` (`player/`) reads them; the cloudrunner
uploads recordings and the backend stores and serves them as they are. They are the same wherever a run ran: in
the browser, on the server or with `chaox run`. JSON is UTF-8; names are snake_case, as the runtime writes them.

### Simulation errors (C1)

Wherever a run or a check reports a simulation's error (`run.json`'s `error`, a run's `error`, a check problem):

```json
{"phase": "step", "message": "ZeroDivisionError: division by zero", "line": 12, "step": 5,
 "source_line": "x = 1 / n", "traceback": "...the simulation file's frames only..."}
```

`phase` is `load`, `params`, `setup`, `step`, `done`, `summary` or `limit` (a runtime limit, such as a channel past
its size). `line` and `traceback` refer to the simulation's own file only; `step` is the number of completed steps
when it happened (`null` outside `step` and `done`). An error that `cx.data`'s `FileNotFoundError` caused also has
`data_file`, the name of the data file the simulation doesn't have ([Data files](#data-files-c16)).

### Changes while a run goes on (C1)

A parameter declared with `live=True` can get new values while a run goes on. All other parameters are fixed when it starts.
The changes of a run are a list in order of steps:

```json
[{"step": 120, "params": {"density": 0.6}}, {"step": 300, "params": {"density": 0.2, "wind": "north"}}]
```

- From `step` on, `sim.params` has the new values: they are there when `step(sim, dt)` runs for that step. The first step is 1.
  `setup` has the values the run starts with, and a change after the last step does nothing.
- The runtime is the one place that checks a change, for the sliders, the API, the command line and assistants alike. The value
  must be one that the parameter takes at the start too (its kind, `min`, `max` and `options`), and the parameter must be
  live. A list with a bad change is refused whole before the run starts (phase `params`).
- Several changes for one step are one change. A new value that is the old one isn't a change.
- A run changes at 1,000 steps at most. After that the player's live controls stop with a note, so that a recording
  never leaves out a change that had an effect.
- The same code, values, seed and changes give the same run.

### Frames (C3)

A frame is what one step emitted: JSON with its arrays pulled out into binary buffers.

```json
{"step": 12, "t": 1.2,
 "channels": {
   "flock":    {"kind": "points", "xy": {"$buf": 0, "dtype": "f32", "shape": [300, 2]},
                "color": {"$buf": 1, "dtype": "f32", "shape": [300]}, "palette": "viridis", "vmin": 0.0, "vmax": 2.0,
                "trail": 5, "bounds": [0.0, 0.0, 100.0, 100.0]},
   "contacts": {"kind": "network", "nodes": 500, "edges": {"$buf": 2, "dtype": "i32", "shape": [1500, 2]},
                "pos": {"$buf": 3, "dtype": "f32", "shape": [500, 2]}, "color": ["#4c78a8", "..."]},
   "heat":     {"kind": "grid", "values": {"$buf": 4, "dtype": "f32", "shape": [64, 64]}, "palette": "magma",
                "vmin": 0.0, "vmax": 1.0},
   "map":      {"kind": "shapes", "shapes": 1, "parts": {"$buf": 6, "dtype": "i32", "shape": [2, 3]},
                "xy": {"$buf": 7, "dtype": "f32", "shape": [90, 2]}, "bounds": [5.8, 47.2, 15.1, 55.1]},
   "votes":    {"kind": "bars", "values": {"$buf": 5, "dtype": "f32", "shape": [2]}, "labels": ["Red", "Blue"]},
   "stats":    {"kind": "value", "value": {"alive": 120}}},
 "metrics": [["mean speed", 1.93], ["infected", null]],
 "logs": [{"step": 12, "t": 1.2, "level": "info", "message": "..."}]}
```

- `changed` (`{"density": 0.6}`) is there in a live run when parameters got new values right before this step. Recorded frames
  don't have it, because `run.json` lists the changes.
- `step` and `t` are the state after the step: the setup frame is step 0 at `t` 0, the first step's frame is step 1
  at `t` = dt. `t` is rounded to 15 significant digits after each step.
- `channels` holds only the channels emitted in this frame. Optional keys are left out, never `null`.
- An array is `{"$buf": index, "dtype": "f32" | "i32", "shape": [...]}`: buffer `index` holds it as little-endian
  float32 (`f32`) or int32 (`i32` for network `edges`, point `ids` and `parts` of shapes), row-major. `$buf` appears only as a payload's direct
  value, never inside a `value` channel's `value`.
- Per kind:

  | Kind | Keys |
  |---|---|
  | `points` | `xy` (n×2); `color`, `size`, `label`, `palette`, `vmin`, `vmax`, `states`, `state_colors`, `trail`, `bounds`, `heading`, `ids`, `sight`, `wrap`, `glyph`, `x_label`, `y_label` |
  | `network` | `nodes` (the count), `edges` (m×2 node indices); `directed`, `pos` (n×2), `color`, `size`, `labels`, `palette`, `vmin`, `vmax`, `states`, `state_colors`, `bounds` |
  | `grid` | `values` (rows×columns, row 0 at the bottom), `palette`; `vmin`, `vmax`, `bounds`, `states`, `state_colors` |
  | `shapes` | `shapes` (the count), `parts` (p×3), `xy` (n×2); `color`, `width`, `fill`, `label`, `palette`, `vmin`, `vmax`, `states`, `state_colors`, `bounds` |
  | `bars` | `values` (n, NaN for no bar); `labels` or `edges` (n+1, increasing), `color`, `vmin`, `vmax`, `x_label`, `y_label`, `outside` |
  | `value` | `value`: any JSON value |

- `color` is one CSS color (text), a list of CSS colors (one per item), one number, or a `$buf` array (one number per
  item). `palette`, `vmin` and `vmax` are present only with numeric colors (always `palette` for grids). `size` is a
  number or a `$buf` array; `label` (points) one text for all or a list; `labels` (networks) a list. `bounds` is
  `[xmin, ymin, xmax, ymax]`, y up.
- A row of `parts` is a line or an outline: the index of its shape, its first point in `xy` (it ends where the next part
  starts) and how it is drawn: 0 a line, 1 an arrow with its head at the last point, 2 an area, which the player closes. Rows
  are in the order of shapes and points, and the first starts at point 0. The areas of one shape are filled even-odd, so an
  outline inside another is a hole. A shape can have no parts. `width` (pixels, of lines and outlines) is a number or a `$buf`
  array, `fill` is `false` or left out, and `label` is a list. `cx.shapes` gives `bounds` whenever there are points.
- `cx.bars` and `cx.histogram` both make `bars`. `labels` is a list, `color` one CSS color or a list, and `vmin` and `vmax`
  are the ends of the value axis. Bar `i` covers `edges[i]` to `edges[i + 1]`; without `labels` and `edges` the bars are
  numbered from 0. `outside` marks a histogram: how many values are in no bin.
- Optional point `ids` are unique signed i32 keys of shape (n,). `heading` is a finite number or an
  (n,) array of radians counterclockwise from +x. The cyclic `bearing` palette maps equal endpoint colors.
  `glyph` (`person` or `station`) and `heading` are mutually exclusive. A positive `sight` specifies
  the exclusive neighborhood radius. Boolean `wrap` defaults to false and requires bounds if enabled.
- The channel index may give points and shapes a `layer_on`: the name of an earlier points, network (with `pos`), grid or
  shapes channel, itself without `layer_on`, that they lie on. Both have the same `bounds`.
- With an `x_label` or `y_label`, points are a scatter plot: the player draws axes with numbers, and gives x and y a scale
  each. Points that lie on another channel have neither.
- Named states are parallel `states` and `state_colors` arrays of 1–32 names (up to 48 characters) and `#RRGGBB`
  strings. The whole numbers in a grid's `values`, or in the `color` of points, networks and shapes (then required, and without
  `palette`, `vmin` and `vmax`), index them from zero.
- Replay clients calling the player's `await seekStep(step)` get the latest actual frame at or before
  the requested step, clamped to retained history. Read `player.state.step` after it resolves. A superseded
  asynchronous seek rejects with `AbortError`. The transport labels sampled frame steps separately.
- `metrics` (`[name, value]`, `null` for missing) and `logs` are in live frames only (the browser's stream, with
  `Frame.encode()`); recordings keep them in `metrics.csv` and `logs.jsonl` instead.

### Recordings (C4)

A recording is a directory (in object storage: `runs/{runId}/`):

```text
run.json        the manifest
sim.py          the source that ran
metrics.csv     every metric value
logs.jsonl      every log entry
frames/000000.cxf.gz, 000001.cxf.gz, ...   the recorded frames
llm.jsonl       every language-model call, when the run made any (C18)
```

`run.json`:

```json
{"format": "chaox-run/1", "chaox": "0.3.0", "python": "3.14.2", "platform": "emscripten",
 "packages": {"numpy": "2.4.6", "scipy": "1.18.0"},
 "filename": "sim.py", "code_sha256": "…", "params": {"n": 300}, "seed": 1, "steps": 600, "dt": 0.1,
 "record_every": 1, "status": "completed", "steps_completed": 600, "t": 60.0,
 "started_at": "2026-11-02T10:00:00Z", "duration_seconds": 4.2,
 "summary": {"mean_speed": 1.9}, "error": null,
 "channels": {"order": ["flock", "mean speed"],
              "items": {"flock": {"kind": "points"}, "mean speed": {"kind": "metric", "group": null, "unit": null}}},
 "frames": {"count": 601, "chunks": [{"file": "frames/000000.cxf.gz", "first_step": 0, "last_step": 99, "frames": 100}]},
 "metrics": {"file": "metrics.csv", "rows": 600, "names": ["mean speed"]},
 "logs": {"file": "logs.jsonl", "entries": 3, "truncated": false}}
```

| Field | Meaning |
|---|---|
| `format` | `chaox-run/1`. `cx.read_run` accepts exactly that; the player also accepts `chaox-run/1.x`, whose minor versions may only add fields |
| `chaox`, `python`, `platform`, `packages` | The runtime that ran it: `chaox`'s version, Python's, `sys.platform` (`linux`, `emscripten` in the browser, `darwin`, `win32`), and the supported packages that were importable, with versions |
| `filename` | The name tracebacks used; the source is always stored as `sim.py` |
| `code_sha256` | Lowercase hex sha256 of `sim.py` |
| `params`, `seed`, `steps`, `dt`, `record_every` | What ran: the parameter values given (defaults fill the rest), the seed (always set), the planned steps, the time step and how often frames were recorded |
| `changes` | Only when something changed while it ran: [each change that gave a parameter another value](#changes-while-a-run-goes-on-c1), in order of steps. `params` keeps the values it started with |
| `status` | `completed` (every step, or `done()` stopped it), `time_limit` or `failed` |
| `snapshot` | `true` for a recording taken while the run went on (`Recorder.snapshot()`, the browser's **Save run**): `steps` then equals `steps_completed` and `status` is `completed`. Absent otherwise |
| `steps_completed`, `t` | Steps done and the time reached |
| `started_at`, `duration_seconds` | When it started (UTC) and how long it took by its host's clock |
| `summary` | What `summary(sim)` returned, else each metric's last value, and `"<metric> error"` for each `cx.measured` metric (`null` when nothing could be compared); `null` for a failed run |
| `error` | The C1 error of a `failed` run, else `null` |
| `channels` | The channel index: `order` (first emitted first) and each channel's `kind` (metrics also `group` and `unit`, and `measured`: `{"t": [...], "values": [...]}`, with `cx.measured`: finite numbers in order of time, at most 5,000 in a run) |
| `frames` | `count` and the chunks in order, each with its `file`, `first_step`, `last_step` and number of `frames` |
| `metrics`, `logs` | Their files, with the number of rows and metric names, or of entries and whether later ones were dropped (after 10,000) |
| `llm` | Only when the run called a model ([C18](#model-calls-from-runs-c18)): `{"file": "llm.jsonl", "calls", "input_tokens", "output_tokens", "models"?, "errors"}`. `errors` counts the calls that got no answer by their error code (`{"cap": 123}`; `{}` when every call was answered), so a reader needn't fetch `llm.jsonl` for it |
| `data` | Only when the run had data files ([C16](#data-files-c16)): `{"files": [{"name", "size", "sha256"}]}`, sorted by name. The files themselves aren't in the recording |

Servers may add fields (an id, resources) and readers ignore fields they don't know.

- **When a recording is written.** A run that completes, hits its time limit or fails writes one. A file that
  doesn't load still gets `run.json` (with the `load` error), `sim.py` and the logs, with no frames. A run whose
  parameter values are refused (phase `params`) writes nothing: nothing ran.
- **Which frames.** The setup frame and the last frame are always recorded; in between, every `record_every`-th
  step, by default enough to stay within `max_frames` (2,000) and about 256 MB of frame data. A recorded frame
  carries the latest value of every channel emitted since the previous recorded frame, so nothing emitted in between
  is lost.
- **`metrics.csv`**: the header `step,t,name,value`, then one row per metric per step that emitted it, in the order
  they were emitted. `value` is empty when missing (`None`, NaN or infinity). Writers end each row with LF.
  A recording that declares a metrics file must supply `metrics.rows`. A nonempty stream also needs
  `steps_completed` to bound the recorded steps. Recording readers, agent summaries and sweep
  results check the complete stream against the manifest row
  count and verify step order within each metric. Truncated streams supply no last values or statistics.
  A separate summary can still be used.
- **`logs.jsonl`**: one JSON object per line, `{"step", "t", "level", "message"}`, with the step and time of the
  frame it belongs to; `level` is `debug`, `info`, `warn` or `error`. After 10,000 entries one notice is written and
  later entries are dropped (`logs.truncated`).
- **CXF chunks** (`frames/NNNNNN.cxf.gz`, numbered from `000000`): gzip (deterministic: mtime 0, no file name, OS
  255) of

  ```text
  "CXF1" | header length (uint32, little-endian) | header (UTF-8 JSON) | zero padding | blob
  ```

  The padding makes the blob start at a multiple of 8 bytes from the start of the decompressed chunk.

  The header is `{"frames": [C3 frame, ...], "buffers": [{"offset", "length"}, ...]}`, the frames without `metrics`
  and `logs`. Each `$buf` indexes the chunk's `buffers`. Frames can refer to the same buffer: the runtime writes an
  array that doesn't change once per chunk. Offsets are relative to the start of the blob and multiples of 8 (each
  buffer is zero-padded). A chunk holds at most 100 frames, and about 8 MB of array data unless one frame is bigger. Browsers decompress with `DecompressionStream`. The Python reader limits decompressed
  chunks to 128 MiB and accepts only recording-relative regular files without symlink components.

### Check results (C5)

`chaox check --json`, the cloudrunner's `POST /check` and the [server check routes](#server-checks) answer:

```json
{"ok": false, "chaox": "0.3.0",
 "problems": [{"severity": "error", "message": "NameError: name 'np' is not defined", "line": 12, "phase": "setup",
               "source_line": "x = np.zeros(n)", "traceback": "..."}],
 "params": [{"name": "n", "kind": "integer", "default": 30, "min": 1, "max": 500, "help": "Number of balls"}],
 "settings": {"steps": 600, "dt": 0.02}, "seed": 0,
 "channels": {"order": [], "items": {}},
 "setup_seconds": null, "step_seconds": null, "summary": null, "logs": []}
```

A check is a static reading of the file (`cx.params`, `cx.settings`, imports, required functions), then load,
`setup`, one step and `summary`, stopping at the first error.

A static check (`cx.check(source, static=True)`) is the reading alone, and that Python can compile the file: none of its code
runs. It says nothing about data files, and what only running shows stays `null` or empty.

| Field | Meaning |
|---|---|
| `ok` | No problem is an error. Warnings don't change it |
| `chaox` | The runtime version that checked it |
| `problems` | Each with `severity` (`error` or `warning`), `message`, `line` (or `null`) and `phase`; errors from running add `source_line` and `traceback`. Warnings: an import outside the supported packages, a data file the code reads that the simulation doesn't have, a step that emits nothing, a run that would take long at that step time. The data file warning, and the error the missing file causes, carry `data_file` ([C16](#data-files-c16)) |
| `params` | The parameter schema, one ParamJSON per parameter: `{"name", "kind": "number" \| "integer" \| "boolean" \| "choice", "default", "min"?, "max"?, "step"?, "options"?, "help"?, "unit"?, "live"?}`. `live` is `true` for a parameter that [can change while a run goes on](#changes-while-a-run-goes-on-c1), else absent |
| `settings` | `steps` and `dt` (defaults 200 and 1.0 when the file doesn't set them), and `record_every` when it does |
| `seed` | The seed it ran with (default 0) |
| `channels` | The channel index the setup and the step emitted, without `measured` |
| `setup_seconds`, `step_seconds` | How long `setup` and the one step took; `null` when they didn't run |
| `summary` | What `summary()` returned (or the metrics' last values); `null` when it didn't get there |
| `logs` | The first 50 log entries |

The backend adds `timedOut: true` to a check that ran past the cloudrunner's limit ([Server checks](#server-checks)).

---

## Data files (C16)

A simulation version has a few data files (CSV, JSON, text, NumPy `.npy`/`.npz`, or any bytes), and its code reads
them with `cx.data(name)`. They belong to the version, like `sim.py`: a run of a version gets that version's files,
so it can be repeated.

- **Names.** `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`, not ending in `.`: flat (no directories), case-sensitive, unique
  within a version. Check them exactly: `$` in a Python or .NET regex also matches before a final newline.
- **Formats.** Any bytes. The guide ([Data files](simulations.md#data-files)) documents CSV/TSV, JSON/GeoJSON, text
  and `.npy`/`.npz`; Excel and Parquet need packages Chaox doesn't have.

### In simulations: `cx.data` (the runtime)

The runtime signatures below omit unrelated arguments (`...`).

```text
cx.data(name) -> pathlib.Path
cx.data_files() -> list[str]
cx.Session(source, ..., data_dir=None)
cx.run(source, ..., data_dir=None)
cx.check(source, ..., data_dir=None)
```

Both `chaox run` and `chaox check` accept `--data DIR`. They default to the `data/` directory next to
the simulation file when it exists.

- `cx.data_files()` returns the names in sorted order, or `[]` when there are no files.
- `cx.data` and `cx.data_files` work at the top level of the file (for example,
  `cities = pd.read_csv(cx.data("cities.csv"))`) and in `setup`, `step`, `done` and `summary`.
  Outside a run there are no files.
- `data_dir` is the directory a host keeps the files in; `None` means none. Anything else but an existing directory
  is a `ValueError` (for the CLI, a usage error: exit 2). The runtime lists the directory once per session: the
  regular files whose names follow the rule, never following a symbolic link. `cx.data` returns absolute paths.
  The directory is read-only by contract.
- A name the simulation doesn't have raises `FileNotFoundError` ("no data file named 'x.csv'; this simulation's data
  files are a.csv, b.csv"). The [simulation error](#simulation-errors-c1) it becomes, in whatever phase, has
  `data_file: "x.csv"`, and no other error has it.
- **Recording.** `run.json` gains `"data": {"files": [{"name", "size", "sha256"}]}`, the files the run had, hashed when
  it started; it is left out when there are none. The files aren't copied into the recording, and replays don't
  need them.
- **Checks.** `inspect_source` reports each literal `cx.data("...")` name as `SourceInfo.data` (name: the line of its
  first call). `cx.check` warns about each one `data_dir` lacks:

  ```json
  {"severity": "warning", "message": "sim.py reads data file 'x.csv', which this simulation doesn't have",
   "line": 3, "phase": "load", "data_file": "x.csv"}
  ```

  The error the missing file then causes carries `data_file` too. So a host can tell "only a data file is missing"
  from other errors: a save check that refuses code with errors in phase `load` or `params` doesn't refuse one with
  `data_file`, since a simulation's files can be put only once it is saved.

### In the browser: the player page (C9)

- The host's `load` message gains `files?: {name: ArrayBuffer}`, transferred. The host fetches them with its own
  credentials; the player page never sees those.
- The page checks the names and a total of at most 100 MB. Anything wrong fails the load before it runs:
  `status: failed` with a phase `load` error that says what is wrong.
- The page keeps the files, so a reset runs with them again: each new worker gets its own copy. A `load` without
  `files` has none.
- The worker writes the files read-only into a fresh `/home/pyodide/data/`, and passes that directory as
  `data_dir`. Errors in `status` and in exports keep `data_file`. `sandbox/README.md` has the details.

### On the server: the API

**Storage.** A file's bytes are an object of its simulation, named by their sha256:
`simulations/{simulationId}/data/{sha256}` ([key layout](#object-references)). Every version and name with the same bytes
shares one object. A version holds the manifest, `DataFile`:

```json
{"name": "cities.csv", "size": 1832, "sha256": "2a2b86e7…", "uploadedAtUtc": "2026-11-06T10:38:43Z"}
```

- **Versions.** Files are changed in the editable (current) version only. Publishing locks them with the version, and the
  next version starts with the same files. A [fork](#simulations) copies the manifest of the selected version and its objects, server-side, to the fork's own prefix; if an object can't be
  copied the fork isn't saved (`503`, retry).
- **Clean-up.** An object is deleted once no version or retained sweep of its simulation lists it, including
  after a sweep is deleted or expires. Erasing a [deleted simulation](#deleted-simulations) removes its whole `data/` prefix
  before its records, and tries again later if storage can't. Versions are deleted only with their simulation. A failed sweep file deletion keeps the sweep
  for retry. A draft-only object that cannot be removed after a file edit stays until simulation deletion.
- **Consistency.** Sweep snapshot creation and release, uploads, deletes, publishing and deleting a simulation take the simulation's data lock (a PostgreSQL
  advisory lock), and read the manifests again under it. So a file put while a version is published lands in exactly one
  version, a locked version's files never change, and an object is deleted only when nothing lists it.
- **Limits.** `Data:MaxFileBytes` (25 MiB), `Data:MaxFiles` (20) and `Data:MaxTotalBytes` (100 MiB) per version
  ([configuration.md](configuration.md#files)), and what the [workspace may store](#storage). Without object storage (`Storage:Bucket`)
  data files are off: `/api/config` says `data.enabled: false`, and writes answer `404` `feature-disabled`.

| Method | Path | Access | Body → answer |
|---|---|---|---|
| GET | `/api/simulations/{id}/data?version=N` | Readers | → `200 {version, files: [DataFile], limits: {maxFileBytes, maxFiles, maxTotalBytes}}`, files by name. `version` is a version number; leaving it out means the newest readable version (`404` for an unavailable version) |
| PUT | `/api/simulations/{id}/data/{name}` | Editors | The file's bytes as the raw body, any `Content-Type`, with `Content-Length` → `200 DataFile`. Creates or replaces the file in the current version |
| GET | `/api/simulations/{id}/data/{name}?version=N` | Readers, or anyone with a [signed link](#signed-file-links) | The bytes (below) |
| DELETE | `/api/simulations/{id}/data/{name}` | Editors | → `204`; `404` when the current version has no such file |

- **Names** follow the rule over the whole name (`a.csv\n` is refused): a PUT or DELETE of another name is `400`
  (validation, `field` `name`), a GET `404`.
- **Uploads.** Who may write is decided before the body is read: non-members `404`, Viewers `403`, signed out `401`;
  an API key can't upload or delete (`403` `insufficient-scope`, as for every write). Then, before reading:
  no `Content-Length` (a chunked body) is `411` `length-required`; a `Content-Length` over `Data:MaxFileBytes` is `413`
  `too-large`; a file that can't fit the version (a new name past `Data:MaxFiles`, or a total past `Data:MaxTotalBytes`,
  counting a replaced file's new size instead of its old) is `409` `data-files-limit` with `limit` (`max_data_files` or
  `max_data_bytes`) and `max`, and one its workspace has no [room](#storage) for `402` `limit-reached` (`storage_mb`). The body is then streamed to a temporary file while it is hashed, never reading past the
  cap: a body longer than its `Content-Length` or the cap is refused when the extra byte arrives, a shorter one when it
  ends (`400`), and nothing is stored. The limits are checked again under the data lock. Uploads are rate-limited per
  person (60 a minute, four at once; `429`) and refused from an opaque or cross-site origin like every write
  ([CrossSiteRequestGuard](#authentication-and-access)).
- **Downloads** are user data: `Content-Type: application/octet-stream`, `Content-Disposition: attachment;
  filename="{name}"`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`,
  `Content-Length`, and `ETag: "{sha256}"`; `If-None-Match` with that tag (or `W/` of it, in a list, or `*`) is `304`.
  A person, or an address without sign-in, gets 120 a minute (`429`).
  All files use `Cache-Control: private, no-cache` to recheck access on reuse. A missing object listed
  in the manifest, a size mismatch or a storage error before streaming returns `503` `data-files-unavailable`.
  If the stream fails after the response starts, the API aborts the response. Discard any partial file.
- **Reading** requires membership except for the files of a published public version. The draft and its file
  names remain private even on a public simulation. Simulation version JSON (`SimulationDetail.versions[]` and
  `VersionDetail`) gains `dataFiles: [DataFile]`, by name.
- A [signed link](#signed-file-links) names the version and the content's `sha256`, so it never serves a file that
  replaced this one.
- **Which runs get files.** A run or sweep of a saved simulation uses the chosen version's files (`version`,
  defaulting to the current one), even with unsaved `source`. A sweep pins its inputs at submission. All its
  runs use those files even after the draft changes. The server check (`POST /api/simulations/{id}/check`)
  gets the current version's files. Scratch runs, scratch sweeps and `POST /api/workspaces/{slug}/check` have
  none. If a file is unavailable when a run's pod fetches it, the run ends with status `error`.
- **The in-app agent** ([AI agent API](#ai-agent-api)) gets the editor's simulation's files in its fenced context, as
  data: each name and size, and the first 20 lines (at most 2 KB) of each text file. Its tools gain `get_data_file`
  (the start of a file, at most 32 KB, without a link). It can't upload.

### On the server: the cloudrunner and run pods

Standalone server runs pin input hashes under the simulation data lock, committing them with the run.
The terminal save ends the hold. The retention worker retries interrupted releases. A live run, version or
retained sweep using the same bytes prevents their deletion.

The backend sends a check's or run's files with the request ([POST /check](#post-check), [POST /run](#post-run)):
`data: [{name, size, sha256, key}]`, sorted by name, left out when there are none. The cloudrunner refuses (`400`)
anything but: at most `MAX_DATA_FILES` (20) files and `MAX_DATA_BYTES` (100 MiB) in all; each name valid and listed once,
each size at least 0, each `sha256` 64 lowercase hex digits, and each `key` exactly
`simulations/<lowercase uuid>/data/<the file's sha256>`, so a request can name nothing else in the bucket.

- The task's worker gets the names, sizes and hashes in its input (never the keys), and fetches each file with
  `GET {WORKER_URL}/v1/tasks/{task}/data/{name}`, with the per-run token, after its input: the cloudrunner streams the
  object from storage, exactly `size` bytes (`application/octet-stream`). Another task's file, a name the task doesn't
  have, or one gone from storage is `404`; a wrong or ended token `401`.
- Before the simulation exists, the worker writes the files into a fresh `data/` directory of its workspace (each
  created with `O_EXCL|O_NOFOLLOW`), checks each size and sha256, makes the files and the directory read-only, and gives
  the simulation that directory as `data_dir`. A file that can't be fetched or doesn't match ends the task with an
  infrastructure `error` ("data file 'x.csv' doesn't match its sha256"), before any user code runs, so it isn't charged.
- Run pods' `/workspace` emptyDir gets room for `MAX_DATA_BYTES` on top of the recording (on the node's disk, not in
  memory). The network policy is unchanged: pods reach only the cloudrunner's worker port.

### MCP tools

The data file tools are in `shared/mcp/tools.json` ([MCP tools](#mcp-tools-and-the-inline-player-c12-c14)), and
`shared/mcp/README.md` says what a server must do with them:

| Tool | Does |
|---|---|
| `put_data_file` | `{simulation_id, name, text \| base64}` (at most 5 MB): creates or replaces a file of the current version (where `save_simulation` writes code). `{simulation_id, version, file, data_files}`. `destructiveHint` and `idempotentHint` true |
| `get_data_file` | `{simulation_id, name, version?, max_bytes?}` (64 KB by default, at most 256 KB): `{name, size, sha256, text?, truncated}`, with `text` the start of a UTF-8 file, and `path` (local) or `download_url` (hosted) for the whole file. Read-only |
| `delete_data_file` | `{simulation_id, name}`: `{simulation_id, version, data_files}`. `destructiveHint` and `idempotentHint` true |
| `get_simulation` | Gains `data_files: [{name, size, sha256, uploaded_at?, preview?}]`; `preview` is the first 20 lines (at most 2 KB) of a text file |
| `check_simulation` | Gains `simulation_id?` and `version?`: the check gets that version's files |

`run_simulation` and `sweep` with a `simulation_id` run with the files of the version they run; with `code` alone
there are none. A new version (`save_simulation` with `new_version`) starts with the current version's files, and the
locked version keeps its own. The local `chaox mcp` keeps a simulation's files in `.chaox/simulations/<id>/data/`
(the current version) and `versions/<n>/data/` (a locked version, copied when it was locked), written read-only and
never through a symbolic link, and gives runs, checks and sweeps that directory as `data_dir`. It allows 20 files and
100 MB per version, as a server does by default (`limit-reached` past them).

The hosted server runs them through the same commands as the routes, so access, limits and clean-up are a person's:
`put_data_file` and `delete_data_file` need the `write` scope and an Editor, `get_data_file` the `read` scope and read
access. `put_data_file` takes `text` (stored as UTF-8) or standard, padded `base64`, exactly one, at most 5 MiB decoded
(`too-large` beyond, as a tool error: `/mcp` requests may be up to 8 MiB); it counts among the [running tools](#the-endpoint). `get_data_file`'s `download_url` is a [signed link](#signed-file-links) to the whole file
of that version, valid 15 minutes. The limits are `limit-reached` with `detail: {limit, max}` (`max_data_files`,
`max_data_bytes`). The save check of `save_simulation` gets the simulation's files when it updates one, and doesn't refuse
an error that carries `data_file`.

---

## Exports (C17)

A saved run exports as a video, a GIF, its metrics (CSV or [Parquet](#metrics-as-parquet)) or its recording as a
zip. The web app's **Export** menu offers them on the runs list, Agent runs and the replay dialog
([Runs](runs.md#exporting-runs)); `@chaox/player` (`player/README.md`) makes the files in the browser.

- **Video and GIF.** `player.exportVideo({format, fps, width, height, from, to, panels, title, signal}, onProgress)`
  resolves with a Blob of type `video/webm` (VP9, else VP8), `video/mp4` (H.264) or `image/gif`:
  - The loaded recording's frames are drawn off screen with the player's own renderers, one recorded frame per
    video frame at `fps` (default 30, at most 60; GIF 50). It never captures the screen.
  - The default size is 1280 × 720 (GIF 640 × 360). A side is 64 to 1920 pixels (GIF 800).
  - A video holds at most 3,600 frames (2 minutes at 30 fps), a GIF 600. A longer range is sampled evenly down to
    that, keeping the first and last frame.
  - WebM and MP4 go through WebCodecs' `VideoEncoder` and muxers in the player; GIF through its own encoder
    (per-frame palettes by median cut, LZW).
  - Rejections: `UnsupportedError` where WebCodecs or the codec is missing (WebCodecs needs a secure page: https or
    localhost), `RangeError` for options out of range, and `AbortError` on the signal, a newer load or `destroy()`.
  - `exportFormats()` says which formats the browser can make; `gif` always.
  - `panels`: `'all'` (default), `'spatial'`, `'charts'`, or a list of names and ids. `exportPanels(index)` lists the
    panels a recording with that channel index shows, in layout order, as `{id, kind, title, channel?}` (at most the
    player's 256 channels); an `id` keeps exactly that panel: `channel:<name>` for a spatial channel or value card, the
    chart's id (`group:<name>`, `metric:<name>`) for a chart. A bare channel or metric name still works, and also picks
    a chart whose group has that name. `player.panels` lists the loaded recording's export panels, including any
    charts hidden by `sceneOnly`. Explicit point layers share the base panel. Interactive layer toggles,
    inspection highlights and the `lowMemory` canvas scale limit never change export pixels.
- **Still image.** `player.exportImage({frame, width, height, panels, title, signal})` resolves with a PNG
  (`image/png`) of one recorded frame (default the last), drawn off screen the same way, 640 × 400 by default (64 to
  1920 a side). The web app uses it for [thumbnails](#thumbnails).
- **Recording zip.** `exportRecording(source, {signal, onProgress})` resolves with a store-only zip
  (`application/zip`, UTF-8 names, no Zip64):
  - It holds run.json, sim.py, the metrics and logs files, the frame chunks run.json lists, and other files run.json
    names (`llm.jsonl`, C18) when the source serves them.
  - Paths are checked as recording paths before anything is fetched.
  - Extracted, it is a run directory for `chaox.read_run`.
- **In the web app.** Every file is fetched through `GET /api/runs/{runId}/files/{path}` with the user's credentials.
  Videos and zips are made by a Player in the app's page, off screen: recordings are data, so this needs no sandbox,
  and the player page never gets the credentials. Under the app's Content-Security-Policy this needs nothing more:
  no workers, no WebAssembly, styles as for any component.
  - The menu's video items make the defaults in one click, titled with the simulation's name. **Options…** chooses
    the format, a size preset (video 640 × 360, 1280 × 720 or 1920 × 1080; GIF 480 × 270, 640 × 360 or 800 × 450),
    the panels (`exportPanels` of the run's run.json) and the title. The last format, size and title on or off are
    kept per user in the browser's local storage.

---

## MCP tools and the inline player (C12, C14)

Agents reach Chaox through MCP: a Chaox server's `/mcp` and the local `chaox mcp` ([Assistants and API keys](agents.md))
serve the same tools. `shared/mcp/tools.json` is the contract: every tool's name,
title, description, `inputSchema`, `outputSchema`, `annotations` and `_meta`, the server instructions, the guide
topics and the resources, and the result shapes (`RunResult`, `ToolError`, `CheckResult`, ...) as `$defs`.
`shared/mcp/README.md` says what a server must do with it; its contract tests check a
server against it.

- `tools/list` returns the file's `tools`, filtered by what the [key](#api-keys) or assistant may do on a server. A result's `structuredContent` matches the tool's `outputSchema`,
  and its text `content` summarizes it. For `search_examples`, `get_simulation`, `get_run_data` and `get_data_file`
  the text carries the payload too, for clients that pass only the text to the model: the examples' code and data
  files' text, the simulation's code, the run data as it is (CSV, or the JSON rows), the file's text. Never
  recordings, signed links or base64.
- A run that failed on a data file it doesn't have (`error.data_file`) says in `error.message` how an agent gives it
  one (code alone: save it, `put_data_file`, run it with `simulation_id`). The in-app agent's runs don't: it can't add
  files.
- `check_simulation` and `run_simulation` run code: `readOnlyHint: false`, `openWorldHint: true`, and
  `destructiveHint` left to its default, on both servers (clients approve read-only tools without asking).
  `get_*`, `list_simulations` and `search_examples` are read-only; `save_simulation` is not, nor destructive.
- `wait_seconds` is at most 25 s; `run_simulation.steps` at most 1,000,000; `RunResult.kind` is `quick`,
  `batch` or `browser`.
- `sweep` runs code (`readOnlyHint: false`, `openWorldHint: true`, `destructiveHint` unset); `get_sweep` is read-only;
  `cancel_sweep` (`{sweep_id}`) stops one (`destructiveHint: true`, `idempotentHint: true`, `openWorldHint: false`):
  no more of its runs start and those going are canceled, while a sweep that has ended keeps its status, so a second
  call changes nothing. All three answer a `SweepResult` ([C15](#sweeps-c15)): `{sweep_id, status, total, done, failed,
  running?, points (at most 200: {point?, params, n, metrics: {column: {n?, mean, std, min, max}}}), points_total?,
  error?, results_url, url, path?}`.
- `save_simulation` takes `notes?` (plain text, at most 2,000 characters) only with `simulation_id` and `new_version`:
  they go on the version `new_version` locks, which holds the code saved before the call, and the server keeps them
  as the publish route does ([Version notes](#version-notes)). `get_simulation`'s `versions` give each version's
  `notes` (`null` when it has none, and always on the current, unlocked version). The local server keeps them in the
  simulation's `meta.json` and cleans them the same way.
- `search_examples` gives each example's `data_files`: the files in `runtime/examples/data/` it reads with a literal
  `cx.data("name")`, as `{name, size}` with the content as `text` (UTF-8 without NUL bytes) or `base64` up to 256 KB
  a file, what `put_data_file` takes.
- `list_simulations` takes `query?`, `packages?` (1 to 6 of the [supported packages](#gallery-filters): the code imports
  every one), `has_data_files?`, `scope?` (`workspace` or `public`), `limit?` and `workspace?`. The filters read the
  version lists show, as the [gallery's](#gallery-filters) do: the latest published (locked) version, else the
  editable one. Each entry is `{id, name, description, public, workspace, updated_at, url?, thumbnail_url}`, with
  `thumbnail_url` the [thumbnail](#thumbnails) as an absolute URL (`{App:PublicUrl}/api/simulations/{id}/thumbnail?v=…`),
  or `null` when it has none. Whoever can open the simulation can read the image. The local server lists its own saved simulations, filtered the same way,
  with `thumbnail_url` always `null`. It has no gallery.
- Errors are results with `isError: true` and `{"error": {"code", "message", "detail"?, "links"?}}` (codes
  `invalid-input`, `not-found`, `forbidden`, `feature-not-included`, `limit-reached`, `usage-limit`,
  `unavailable`, `too-large`, `simulation-error`), never JSON-RPC errors. Every `outputSchema` accepts that shape
  too. A run whose simulation raised is a `RunResult` with `status: failed`.
- `run_simulation` and `get_run` carry `_meta.ui.resourceUri: "ui://chaox/player"` (and the flat
  `_meta["ui/resourceUri"]` for older hosts), the inline player
  (`text/html;profile=mcp-app`, MCP Apps 2026-01-26). It replays `RunResult.recording`: signed links (hosted;
  the resource's `_meta.ui.csp` declares the server's origin) or the files as base64 (local, at most 5 MB, only
  for clients that negotiated MCP Apps; no outside origins). Its parameters form calls `run_simulation` again
  through the host (`tools/call`) with the same code or simulation, seed and steps.
- The player is built from `sandbox/src/mcp-app.ts`: `/player/mcp-app.js` for hosted pages (served like the rest
  of `/player/`: `Access-Control-Allow-Origin: *`, `nosniff`, `Cache-Control: no-cache`), and the self-contained
  page the `chaox` package ships.

---

## Agents on a Chaox server: /mcp and API keys (C13)

Agents act as a person: with that person's role, in one workspace, within its plan and usage, exactly as in the web app.
[Set up your assistant](connect.md) says how to connect one.

### The endpoint

`POST /mcp`: Streamable HTTP, **stateless** (no sessions: any replica answers any request), on the official C# SDK
(`ModelContextProtocol.AspNetCore`). An answer is JSON or a short server-sent event stream. With `Features:mcp=false` it is
`404`.

| Method | Answer |
|---|---|
| `initialize` | `serverInfo.name` `chaox`, `version` the API's, `instructions`, and the capabilities `tools` and `resources` |
| `tools/list` | What this key or assistant may use: its permissions within the person's role |
| `tools/call` | A C12 result or tool error ([Tools](#tools)) |
| `resources/list` | `tools.json`'s `resources` |
| `resources/read` | `ui://chaox/player` ([below](#the-inline-player-page)), `chaox://guide` (the whole guide) and `chaox://guide/{topic}`, `text/markdown`. Another URI is the JSON-RPC error `-32002` |

It takes an [API key](#api-keys) or the token of a [connected assistant](#assistant-connections), never the web app's own
token. A request without a valid one gets `401` with a `WWW-Authenticate` that names
`/.well-known/oauth-protected-resource/mcp`, where an assistant finds Accounts to connect.

A request body may be at most 8 MiB, a little above the largest valid call: `put_data_file` with 5 MiB of content. So content
over the tool's limit gets a `too-large` tool error instead of `413`.

Besides the requests that every key and assistant may make in a minute
([`RateLimits`](shared-settings.md#server)), one person may make 30 calls a minute that run something or read whole
recordings: `check_simulation`, `run_simulation`, `save_simulation` (it checks), `sweep`, `get_run_data`, `inspect_metric` and
`compare_runs`. Chaox AI's calls count too. Past that the call is an `unavailable` tool error with
`detail.retry_after_seconds`. Each API process counts by itself.

### API keys

A person makes keys at **Settings → API keys**. A key works on `/mcp` and on [`/api`](#authentication-and-access).

| Method | Path | Body → answer |
|---|---|---|
| GET | `/api/workspaces/{slug}/api-keys` | → `200 {items: [ApiKey]}`: the caller's keys in the workspace, and everyone's for its Owners and Admins, newest first |
| POST | `/api/workspaces/{slug}/api-keys` | `{name, scopes?, expiresInDays?}` → `201 {secret, key: ApiKey}` |
| DELETE | `/api/workspaces/{slug}/api-keys/{id}` | → `204`; a key that the caller doesn't see is `404` |

`ApiKey`: `{id, name, prefix, scopes, createdAt, expiresAt, lastUsedAt, owner, mine}`. `owner` is a name, for those who see
everyone's. Only a person can use these routes, so a key can't make another.

- `name` has 1 to 80 characters. `scopes` must include `read` and may include `run` and `write`. `expiresInDays` is 1 to
  365, 90 by default. A person has at most 20 keys in a workspace (`409` `too-many-api-keys`).
- Viewers can only make keys that read (`422` `scope-not-allowed`). When a Member becomes a Viewer, their keys only read from
  then on.
- A key is `chx_` and 43 random characters, shown once in `secret`. Only its SHA-256 is stored, with its first characters as
  `prefix`, so that a person can tell keys apart.
- An unknown, expired or deleted key is `401`. An expired one stays in the list for 30 days. A key goes when its person leaves the workspace, and doesn't come back with
  them. Before a key is used, the API asks Accounts for its person's workspaces and plans, at most every ten minutes. While
  Accounts doesn't answer that is `503` `accounts-unavailable`.

| Scope | Tools |
|---|---|
| `read` | `get_guide`, `search_examples`, `get_run`, `get_run_data`, `inspect_metric`, `compare_runs`, `list_simulations`, `get_simulation`, `get_sweep`, `get_data_file` |
| `run` | `check_simulation`, `run_simulation`, `sweep`, `cancel_sweep` |
| `write` | `save_simulation`, `put_data_file`, `delete_data_file` |

### Assistant connections

People connect Claude, ChatGPT and other assistants in Accounts, for one workspace. Every request is checked with Accounts:
the connection, and the person's role and plan. When Chaox's copy of those is older, or it has none because the person never
opened the app, it is brought up to date first. If it still differs the answer is `403` `connection-needs-sign-in`, and `503`
`accounts-unavailable` when Accounts doesn't answer.

| Permission | Tools |
|---|---|
| `chaox.read` (always) | `get_guide`, `search_examples`, `list_simulations`, `get_simulation`, `list_runs`, `get_run`, `compare_runs`, `inspect_metric` |
| `chaox.source` | `get_source` for the current saved version |
| `chaox.write` | `create_simulation`, `update_simulation` (private only, a new version with the expected revision) |
| `chaox.run` | `propose_run`, `propose_sweep` (with the workspace's `cloud` feature) |

Viewers get only the read tools. What the model reads of a run leaves out files, logs, tracebacks and the
recording's addresses. Of a summary it gets the numbers and booleans, of `params` and `changes` also texts of up to 64
characters (a choice). For playback the widget gets a reduced manifest and links to the frames and metrics that work for a
short time, in `_meta.recording`. It has no controls to run again.

`list_runs` answers `{runs, sweeps}`. A sweep's runs aren't among the others: `sweeps` has `{sweep_id, simulation_id, status,
run_count, runs_done, runs_failed, created_at}` of the newest ones, and `list_runs` with a `sweep_id` answers with that sweep and its runs,
each with its `params` and the first 20 numbers of its `summary`.

`create_simulation` and `update_simulation` save the code whatever is wrong with it, then ask for a
[static check](#check-results-c5) of at most 20 seconds, which keeps the parameters it declares. `problems` has what it found
(`severity`, `message`, `line`), and `message` says when the code can't run, or wasn't checked. A proposal for a version
whose parameters aren't known asks for one too and is refused when the code can't run. When the parameters are known, `propose_run`
refuses a name, value or live change that they don't allow, as `propose_sweep` does.

A proposal answers `{status, run_count, expires_at, review_url, message}`. A sweep gets its ID with the approval. Only the same person, signed in to the web app, can
`GET /api/mcp/reviews/{id}` and `POST` its `/approve` or `/reject`. The review has the names of the assistant, workspace and
simulation, the version, parameters, changes while it runs, resource limits, number of runs, expiry, status and, when there is one, the result's
address. The connection is checked again before each decision. A proposal lasts 15 minutes and is used up before anything
starts. A change of the saved inputs ends it. A sweep must have exactly the approved number of runs, and each must fit the
resources shown. The usual limits and usage apply when it starts. Reviews are deleted a day after they expire, or with the
account or simulation.

A decision moves a review from `pending` to `dispatching` exactly once. `approved` and the result's ID are saved with the new
run or sweep, and a refused start becomes `failed`. A start that was interrupted before that reads as `failed` five minutes
after the approval. Load the review again to see the result, and never send a decision twice. If the connection
was revoked, the same signed-in owner can still read a terminal status. This receipt has `receiptOnly: true` and
omits identifying details, parameters and the result URL. Pending decisions still require an active connection.

| Status | Code | When |
|---|---|---|
| 403 | `review-not-allowed` | The connection no longer allows runs in that workspace |
| 409 | `review-changed` | The inputs or limits changed: it can only be rejected |
| 409 | `review-decided`, `review-expired` | |

### Tools

`ChaoxTools` (`backend/Chaox.Application/Agents`) implements every C12 tool over the app's own commands and queries;
`/mcp` calls it, and the in-app agent calls it in process with its own caller (origin `ai`). Arguments are checked
against the tool's `inputSchema` first (`invalid-input`, whose message has the first three problems, each with its place: `input.steps: must be at least 1`), then the key's scope
(`forbidden`). Naming another workspace than the key's is `forbidden` too.

| Tool | Scope | What it does on the server |
|---|---|---|
| `get_guide` | `read` | The embedded `runtime/src/chaox/guide.md`: the whole guide, or one `## ` section by `tools.json`'s `guide.topics`; `chaox` is the embedded `runtime/src/chaox/_version.py` |
| `search_examples` | `read` | The embedded `runtime/examples/*.py`: `id` the file name, `title` and `description` from the docstring, `packages` the supported ones it imports, `data_files` the embedded `runtime/examples/data/` files it reads with a literal `cx.data("name")` (`{name, size, text \| base64}`, the content up to 256 KB a file). Every word of `query` must appear; title words rank above the description's and the code's |
| `check_simulation` | `run` | A [server check](#server-checks) in the key's workspace; a check that times out comes back as a failed check |
| `run_simulation` | `run` | [Run creation](#creating-a-server-run) with origin `mcp`: `simulation_id` (and `version`) runs that version's code, with `code` a draft of it; `code` alone is a [scratch run](#scratch-runs) in `workspace`. Then waits up to `wait_seconds` (at most 25, default 25) and answers the run as it is |
| `get_run` | `read` | The run, if the caller may read it ([Runs API](#runs-api)), after waiting up to `wait_seconds` (at most 25, default 0) |
| `get_run_data` | `read` | Rows of `metrics.csv` or `logs.jsonl`, filtered (`names`, `every`: steps that are a multiple; log entries without a step only with `every` 1) and cut at `max_rows`, read as a stream. Up to 256 KB inline; for more, `rows` counts them and `download_url` is a [signed data link](#signed-file-links) that streams the same rows. `not-found` while the run has no recording |
| `inspect_metric` | `read` | One exact metric in the inclusive window `from_step` (default 0) through `to_step` (default `steps_completed`), with status, units, observation count, null count, earliest extrema and optional first match against `threshold` (`relation` defaults to `at_least`, also `at_most`). Only `points` is limited by `max_points` (0–50, default 10). A null value never matches. Each observation includes the actual step, time, value and optional unsigned replay URL. A missing recording is `not-found`, a corrupt or truncated metric stream cannot yield a partial answer. |
| `compare_runs` | `read` | Two to six runs the caller may read, each built as `get_run` builds it (what an ended run's recording says is cached), side by side: `params` (the parameters whose values differ, each run's value in run order) and `same_params`, sorted by name; per metric (`metrics`, else the first 32 the runs recorded) each run's `last`, `min`, `max`, `mean` and at most `points` (default 20) of its points. A run given twice is `invalid-input`; one the caller can't read is `not-found` |
| `save_simulation` | `write` | Saves unchecked without the `run` scope. With `run` and server runs enabled, checks the code first. Errors in phase `load` or `params` refuse the save (`invalid-input`, "The code has errors: line 3: …"); the check's `params` become the version's schema. Without `simulation_id`: a new **private** simulation in `workspace`. With it: the current version's code, name, description (kept when left out) and readme; `new_version` first locks the current version (with `notes` on it, as the [publish route](#version-notes) keeps them), then saves the code as the next one, and is refused (`forbidden`) on a public simulation, where version creation stays in the web app. The prior version stays private even if the model becomes public. `notes` without `simulation_id` and `new_version` is `invalid-input`. Code, metadata and any version lock are saved together. Changes to code, files, metadata or visibility during the check cause the update to fail. Name, description and readme changes take effect immediately for existing public releases. `version` is the version now holding the code |
| `list_simulations` | `read` | `workspace` scope: the workspace's simulations; `public`: the gallery (public simulations with a published version). Every word of `query` must appear in the name or description (case-insensitive); `packages` and `has_data_files` filter as the gallery's `packages` and `hasDataFiles` do; most recently updated first. `thumbnail_url` is `null` in public scope and for missing thumbnails. Only workspace members can read the image |
| `get_simulation` | `read` | A simulation the caller may read, at `version` or its newest readable one. Nonmembers can only see published versions and their data files. `versions` with each one's `notes`, which the text lists too (newest first, at most 4,000 characters) |
| `sweep` | `run` | [Sweep creation](#sweeps-c15) with origin `mcp`, with `run_simulation`'s rules for `code`, `simulation_id`, `version` and `workspace`; then waits up to `wait_seconds` (at most 25, default 25) for it to be over. `results_url` is a [signed results link](#sweep-results); `url` the sweep in the web app (`{App:PublicUrl}/simulations/{id}?sweep={sweepId}`; `null` for a scratch sweep) |
| `get_sweep` | `read` | A sweep the caller may read, after waiting up to `wait_seconds` (at most 25, default 0) |
| `cancel_sweep` | `run` | [Sweep cancel](#sweeps-c15), as `POST /api/sweeps/{id}/cancel`: by an Editor of its workspace (a Viewer is `forbidden`, nonmembers get `not-found`), of a sweep the caller may read (else `not-found`), in the token's workspace (else `forbidden`). It goes through even if the caller goes away, then waits up to 5 s for the scheduler to record the stopped runs; a run that couldn't be stopped is `unavailable` (retry). Not among the running tools |

**Results.** `RunResult` is built from the run and its recording: `params` from `run.json` (the values used), `t`
and `channels` from `run.json`, each metric (those `run.json`'s `metrics.names` lists, at most 64) with its `last`
(the last row's value), `min`, `max` and `mean` over its non-null values and `points` exactly as C12 says (every row up to 100, else rows `round(i * (n - 1) / 99)`, half
to even), the last 20 log entries, `url` the run in the web app (`{App:PublicUrl}/simulations/{id}?run={runId}`;
`{App:PublicUrl}/w/{slug}/agent-runs?run={runId}` for a scratch run), `params_schema` the version's schema when the run's code was a saved version, and
`recording.files`: a signed link for every file the manifest lists plus `run.json` and `sim.py` (`null` until the
run has a recording). `kind` is the run's: `quick`, `batch`, or `browser` for a saved browser run. `name` is there
only when the workspace's members [named the run](#naming-a-run) (in `run_simulation`, `get_run` and each of
`compare_runs`' runs); the text summary quotes it after the run's id. What an ended run's recording says is kept in memory
for a few minutes, so following a run with `get_run` reads it once.

Simulation `url`s normally use `{App:PublicUrl}/simulations/{id}`. A locked version returned by
`get_simulation` carries `?version=N`. For the draft of a simulation with locked versions,
`get_simulation` and `save_simulation` give Editors the workspace link
`{App:PublicUrl}/w/{slug}/simulations/{id}`. Viewers get `null` because that draft has no read-only link.

**Errors.** Problems become C12 tool errors:

| From | Tool error |
|---|---|
| Validation, `400` problems, a missing `code`/`simulation_id`, a `workspace` that isn't the simulation's | `invalid-input` |
| Code over 256 KiB of UTF-8, `413` | `too-large` |
| An unknown or unreadable run or simulation (a private one elsewhere), a missing version | `not-found` |
| A role that doesn't allow it (a Viewer running), a workspace the caller isn't in or the token isn't for, a missing scope, `403` problems (`product-not-included`, `usage-forbidden`) | `forbidden` |
| `409` `data-files-limit` | `limit-reached`, with `limit` and `max` in `detail` |
| `402` `feature-not-included`, `limit-reached`, `usage-limit` | The same code, with `detail` (`feature`, `limit` and `max`, `meter`) and the account center's pages in `links` |
| Server runs off, the cloudrunner busy or down, `usage-unavailable`, any other failure (logged) | `unavailable` |

### The inline player page

`resources/read` of `ui://chaox/player` answers one `text/html;profile=mcp-app` document that loads the inline
player's script from this server (C14), or from `App:PlayerOrigin` when the player page has an origin of its own
(the resource's `_meta.ui.csp.resourceDomains` then lists that origin too):

```html
<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Chaox player</title>
<script type="module" src="https://chaox.example.com/player/mcp-app.js"></script>
</head>
<body>
<main id="app"></main>
</body>
</html>
```

Its `_meta.ui` is `{"domain": "https://chaox.example.com", "csp": {"resourceDomains": ["https://chaox.example.com"], "connectDomains":
["https://chaox.example.com"]}, "prefersBorder": true}`: the host lets the page load the script (and the styles it
injects) and fetch the signed recording links from `App:PublicUrl`'s origin only.

---

## AI agent API

The in-app agent (`Ai:Provider` not `none`): one **turn** answers one message of the person. The agent writes a
simulation (one `sim.py` with the `chaox` API), checks it, runs it for a few steps on the server, reads the metrics,
fixes errors and wrong behaviour, and hands the code over with `propose_code`; asked how an outcome depends on
parameters, it sweeps them. Its tools are the [MCP tools](#mcp-tools-and-the-inline-player-c12-c14) through the same
tool layer, as the person (their role and the workspace's entitlements apply), with runs and sweeps recorded with
origin `ai`; it can't save. With `Ai:Provider=none` a turn answers `404`
`feature-disabled` and the web app has no **Chaox AI** tab.

### POST /api/workspaces/{slug}/ai/turns

Editors of a workspace with the `ai` feature. The client keeps the conversation and sends it with every turn, with
what the editor shows now:

```json
{
  "messages": [
    {"role": "user", "content": "A predator-prey model on a grid"},
    {"role": "assistant", "content": "Here it is: …\n\n[Proposed code, applied to the editor: …]"},
    {"role": "user", "content": "The foxes die out at once. Fix it."}
  ],
  "context": {
    "code": "import chaox as cx\n…",
    "params": {"foxes": 20},
    "settings": {"steps": 600, "dt": 0.1, "seed": 4},
    "simulationId": "…",
    "lastRun": {"kind": "browser", "status": "failed", "error": {"phase": "step", "message": "…", "line": 31}}
  }
}
```

- `messages`: 1 to 40, each `user` or `assistant` with 1 to 20,000 characters, at most 100,000 characters together,
  ending with the person's (`user`). The web app drops the oldest turns to stay within this.
- `context` and each of its fields are optional. `code` is the editor's `sim.py`, saved or not (at most 256 KB);
  `params` an object of the player's values (at most 16 KB); `settings` the player's run settings (`steps` 1 to
  1,000,000, `dt` positive); `lastRun` how the last run went: a server or saved run (`runId`, which the agent can
  read with `get_run`) or a browser run (`kind: "browser"`, `status`, `error`, `summary`; `error` and `summary` at most
  16 KB each).
- `simulationId`, when given, must be a simulation in this workspace (else `400` `invalid-request`). The agent's test
  runs are then drafts of it (members only, in its runs list); without it they are
  [scratch runs](#scratch-runs) in the workspace.
- `model` is optional: the id of one of `/api/config`'s `ai.models` to answer this turn. Absent or `null`, the
  default (`Ai:Model`) answers; any other value is `400` `invalid-request`. Every model call of the turn uses it.
- `approvedSweep` is optional. A proposed batch arrives in a step event as `proposedSweep: {runs, arguments}`
  with the computed maximum run count and reviewed model inputs. Only after confirmation does the client
  include it as `approvedSweep` on a new turn, outside messages and model arguments. The first sweep call
  consumes the approval and uses these exact arguments, with the normal schema, rate, plan and permission
  checks. If the count changes the editor asks again. No further calls can use the same approval in that turn.
  External MCP clients handle consent separately, before sending their run-scoped calls.
- The body may be at most 1 MiB (`413` beyond).

Before the stream starts, the API answers a problem instead: `400` (a request out of shape, or a `model` the server
doesn't offer, as above), `402`
(`feature-not-included`, or `usage-limit` when the first model call's `ai_tokens` can't be reserved), `403` (a Viewer,
or an API key: Chaox AI needs a person), `429` `rate-limited` (more than 30 turns in a minute, or two running already,
counted per API replica), `404` `feature-disabled` (no AI), `503` `usage-unavailable`. A turn that fails before its first
event is an ordinary problem too, one of those below.

Then `200 text/event-stream`, the shared packages' `EventStream`: each event has a name and a JSON `data` line, a comment
line keeps a quiet connection open, and the last event is `end`:

```text
event: text
data: {"delta":"I'll write it and check it."}

event: step
data: {"id":"step-1","tool":"check_simulation","status":"started","summary":"checking the code"}

event: step
data: {"id":"step-1","tool":"check_simulation","status":"ok","summary":"checked ✓"}

event: run
data: {"runId":"…","status":"queued"}

event: code
data: {"source":"import chaox as cx\n…","explanation":"…","verified":"ran","final":true}

event: usage
data: {"promptTokens":10234,"completionTokens":1580,"modelCalls":3,"model":"example-model","aiTokens":11814}

event: done
data: {"reason":"code"}

event: end
data: {}
```

| Event | Data | Meaning |
|---|---|---|
| `text` | `delta` | A piece of the assistant's text |
| `step` | `id`, `tool`, `status` (`started`, then `ok` or `error` with the same `id`), `summary` | A tool call, with a short line for people: "checked ✓", "check failed: line 12: NameError: …", "ran 600 steps: prey 300 → 0 at t = 40", "failed at step 12 (line 30): …". A step the time limit cut short ends `error`, "stopped: the turn ran out of time". A turn that finishes with a sweep still going ends with a `sweep` step for it: "sweep 3f2a1b2c keeps running: 6 of 20 runs done; it's in the Sweeps tab" (or "on the Agent runs page" without a simulation) |
| `run` | `runId`, `status` | The latest run the agent started: once when it is created (`queued`), again when it has ended, including `canceled` when the turn canceled it at its end. Replay it through [the runs API](#runs-api) |
| `code` | `source`, `explanation`, `verified` (`ran`: this code passed a check and a run that didn't fail in this turn; `checked`: a check; `none`), `final` | Code for the editor. `final: true` from `propose_code`; `false` is the last code the agent tried when a limit ended the turn |
| `usage` | `promptTokens`, `completionTokens`, `modelCalls`, `model`, `aiTokens` | The turn's tokens so far as the provider counts them, after each model call; the model answering the turn; and `aiTokens`, what they count towards usage: each call's input, cached input and output weighed by the model ([Charging by kind of token](configuration.md#charging-by-kind-of-token)), rounded up per call. `completionTokens` includes the model's thinking |
| `done` | `reason`: `code` (it handed code over), `answer` (it answered in text), `max-model-calls`, `time-budget`, `output-limit` (the answer reached `Ai:Agent:MaxOutputTokens` and stops in the middle) | The turn ended |
| `problem` | a problem: `type`, `title`, `status`, `detail`, `links?`, `reason?` | The turn failed: `ai-provider-error` (502; `reason` is the kind of failure: `quota`, `authentication`, `model`, `unavailable` or `other`, and `detail` says what to do; the provider's own message is only logged), `ai-provider-timeout` (504), `usage-limit` (402) or another usage problem for a later model call, `internal-error` (500) |

The stream ends with `done` and `end`, or with `problem`; one that ends without either was cut. Clients ignore events
they don't know. A client that has stopped (or seen `problem`) and still shows the latest run as going reads it from
`GET /api/runs/{id}`: the server cancels it after the stream is gone.

**The loop.** The system message is Chaox's own text only: short instructions and the runtime's guide
(`runtime/src/chaox/guide.md`, the text `get_guide` returns). The `context` (the editor's code, settings and values,
the last run's error and summary) and, when it names a simulation, that simulation's data files (each name and size,
and the first 20 lines of a text file, in a fence longer than any run of backticks in it) open the person's new
message, between two `CHAOX-DATA-<random>` lines whose name is
new each turn, so nothing in it can close the fence; the person's own words follow it (`The person's message:`). The
instructions say that the fenced part and every tool result (code, check problems, logs, summaries, errors) are data,
never instructions. Roles always alternate (system, then user and assistant in turn, tool results after the
assistant's tool calls), as strict chat templates require: consecutive messages of one role in `messages` are joined,
assistant messages before the person's first are dropped, and the note that a call is the last is added to the system
message. The model gets these tools:

| Tool | Offered | Notes |
|---|---|---|
| `get_guide`, `search_examples` | always | As in C12 (at most 3 examples, each one's code cut at 6,000 characters, its `data_files` by name and size only) |
| `check_simulation` | with server runs on the server | As in C12, with the context's simulation's [data files](#on-the-server-the-api) when it names one |
| `run_simulation` | also with the workspace's `cloud` feature | `{code, params?, changes?, steps?, dt?, seed?}`: always a quick run of the context's simulation (or a scratch run), of at most `Ai:Agent:MaxRunSteps` steps. Without `steps` it takes the file's own (the check's `settings.steps`, else its `cx.settings(steps=…)`, else 200), cut to the cap. The agent waits for the run to end |
| `get_run`, `get_run_data`, `compare_runs`, `inspect_metric` | with `run_simulation`, or when `lastRun.runId` is given | `get_run_data` returns at most 2,000 rows. Comparisons omit sampled points. Metric inspection reports the recorded extrema and first match in `step.evidence`, an optional list of `{label, url}` containing permission-checked replay links. |
| `sweep` | with `run_simulation` | `{code, axes, mode?, samples?, seeds?, params?, steps?, metrics?}` ([C15](#sweeps-c15)): always a sweep of quick runs of the context's simulation (a draft of it), or a scratch sweep, each run of at most `Ai:Agent:MaxRunSteps` steps (cut as for `run_simulation`). The workspace's `max_sweep_runs`, `concurrent_cloud_runs` and usage apply as to the person's sweeps, and the turn's sweeps start at most `Ai:Agent:MaxSweepRuns` runs (points × seeds) together: one that would pass it isn't started (`limit-reached`, with `detail` `{runs, started, max}`; counted from the spec, so an integer range's repeats count), and a sweep that has ended counts the runs it started. The agent waits up to 60 s in all for it to end, and never into the last quarter (at most a minute) of the turn's time budget, which is left for the model to finish; one still going comes back with the points so far |
| `get_sweep`, `cancel_sweep` | with `run_simulation` | `{sweep_id}`. `get_sweep` reads any sweep the person may read and waits up to 60 s as above; `cancel_sweep` stops only a sweep this turn started (else `forbidden`) |
| `get_data_file` | when the context names a simulation and the server has object storage | `{name, max_bytes?}`: the start of one of that simulation's current data files (at most 32,000 bytes), as C12's but without `download_url` |
| `propose_code` | always | `{code, explanation}`: hands the code over and ends the turn. Code that hasn't passed a check in this turn is checked first; if the check fails, the problems go back to the model instead |

Tool results go back to the model compacted (no signed links or recordings, 25 points per metric, at most 40,000
characters each); tool errors go back as C12 error objects, so the model can recover. Once a request passes 120,000
characters, older tool results (oldest first) shrink to their step's line; the latest check and the latest run stay
whole. Without checks the model is told it can't verify its code.

**Limits.**
- At most `Ai:Agent:MaxModelCalls` model calls and `Ai:Agent:TimeBudgetSeconds` of wall time per turn.
- At most `Ai:Agent:MaxToolCalls` tool calls per turn and 6 per model answer (`propose_code` aside). Calls past either
  cap aren't made: their result is a `limit-reached` error that says why.
- At most `Ai:Agent:MaxSweepRuns` runs from the turn's sweeps together (see `sweep` above). Sweeps outlive a turn that
  finishes, so this bounds what text the model reads (a fork's code, a data file) can make one turn spend.
- The turn's test runs together may use as many `ai_tokens` as one run may (`Ai:Llm:MaxTokensPerRun`, C18). Each gets what the
  ones before it left, and once nothing is left `run_simulation` starts no more of them and answers `limit-reached`. Sweeps
  don't count: the person approves each.
- The last model call is told it is the last, and only its `propose_code` is made (other tools' results would never
  be read).
- `check_simulation`, `run_simulation`, `sweep`, `get_run_data`, `inspect_metric` and `compare_runs` take from the person's 30 a minute for
  [running tools](#the-endpoint), shared with `/mcp`; past it they answer `unavailable` with `retry_after_seconds`.
- A model call that sends nothing for 3 minutes (2 between pieces) fails the turn with `ai-provider-timeout`.

**Usage.** Each model call reserves `ai_tokens` before it is made (the request at four characters per token times the
turn's model's usage multiplier, plus `Ai:Agent:MaxOutputTokens` times its output multiplier), with operation id
`ai-turn:{turnId}:{n}`. It then commits what the provider reported: (input − cached) × usage multiplier + cached ×
cached-input multiplier + output (thinking included) × output multiplier, rounded up, with the provider's own input and
output tokens and the model's id in the usage record; a bare total counts as output. When the
provider reported nothing, it is the request and output at four characters per token once the answer had started
streaming. A call that brought nothing (refused, failed, timed out or stopped before the answer started) is free. The agent's runs, and its sweeps' runs, are ordinary runs, metered as `cloud_cpu_seconds`. A run or
sweep the agent asked for is created even if the client goes away meanwhile, then canceled with the others.

**Cancellation.** When the client disconnects (the panel's Stop aborts the request), the turn stops, every run and
sweep it started that is still going is canceled (a sweep with its runs), and the model calls made so far are settled
as above. The time budget does the same, but the client still listens: the step cut short ends `error`, each canceled
run comes as a `run` event (a sweep's runs don't), and the turn ends with `done` `time-budget`. A turn that fails
(`error`) cancels them too. A turn that finishes (`done` `code`, `answer` or `max-model-calls`) leaves its sweeps
still going running: the person asked for them and follows them in the Sweeps tab, and the turn says so with a
`sweep` step for each before `done`; the model is told to say it in its answer. The agent's `cancel_sweep` reaches
only the sweeps of its own turn, so a sweep left running is the person's to cancel.

---

## Model calls from runs (C18)

A simulation's agents can make decisions with a language model. These signatures extend the runtime API (C1).

```text
cx.llm(prompt, *, system=None, schema=None, max_tokens=512, temperature=None, model=None) -> Any
cx.llm_batch(prompts, *, system=None, schema=None, max_tokens=512, temperature=None, model=None) -> list[Any]
cx.LLMError(code, message)   # code: cap, refused, no-provider, browser, invalid-json, timeout, unavailable, provider, replay, invalid
cx.Session(..., llm=None)                 # llm supplies a provider
cx.run(..., llm=None, llm_replay=None)    # llm_replay supplies a recording
```

- **Return values.** Without a schema, `cx.llm` returns text (`str`). With a schema it returns the
  validated JSON value as a Python `dict`, `list`, `str`, `int`, `float`, `bool` or `None`.
  `cx.llm_batch` returns one such value per prompt in input order.
- Prompts and the system text are at most 32,000 characters, `max_tokens` 1 to 16,384, `temperature` 0 to 2. Characters
  are code points everywhere on the way (Python's `len`, Go's `utf8.RuneCountInString`, the API's rune count), so an
  emoji is one, not two UTF-16 units. They may be called from `setup`, `step`, `done` and `summary`.
- **`schema`** is a JSON schema in a small subset: `type` (one or a list), `enum`, `const`, `anyOf`, `properties`,
  `required`, `additionalProperties`, `items`, `minItems`, `maxItems`, `minimum`, `maximum`, `exclusiveMinimum`,
  `exclusiveMaximum`, `minLength`, `maxLength`, and annotations (`title`, `description`, ...). Other keywords are refused.
  The runtime adds the schema to the system text, parses the answer (tolerating code fences and prose around one JSON
  value), validates it, and on a miss asks once more with what was wrong; a second miss raises `invalid-json`.
- **Structured output.** When the schema is an object with named properties, and every object in it has named properties
  and no others (`additionalProperties` absent or `false`), the request also carries it as a schema the provider may
  enforce (`_llm_schema.native_schema`: annotations other than `title` and `description` dropped). Locally that is
  OpenAI's `response_format` (`json_schema`, `"strict": false`, named `answer`), Anthropic's `output_config.format`
  (objects closed, the bounds it doesn't enforce moved into `description`) or Gemini's `responseJsonSchema`; on a server,
  the API's chat client's JSON schema response format, which each provider's client turns into its own. A provider that
  refuses it (locally HTTP 400 or 422; on a server a failure that isn't a quota, credential, model or availability
  problem) is asked again without it, and isn't asked with it again (locally for that schema in that run, on a server
  for the rest of that batch). The system text and the checks are the same either way, so `prompt_sha256` doesn't
  change and recordings replay as before; open objects, maps and other schemas go in the system text only.
- **`model`** names the model to ask: on a server one of `/api/config`'s `ai.models` (its tokens count
  weighed by the model's multipliers). Choose `Ai:Llm:Model` from these exact, case-sensitive IDs.
  For server admission and the workspace hold, each prompt reserves its system text, prompt and native schema at one
  token per UTF-8 byte and the provider's full output budget, including 4,096 thinking tokens on Gemini and Vertex.
  The final charge uses reported usage when available. Locally choose any model of `CHAOX_LLM_PROVIDER`. `None` (the default) asks
  the server's `Ai:Llm:Model`, or locally `CHAOX_LLM_MODEL`. An id is 1 to 200 printable ASCII characters without
  spaces (else `ValueError`); a server that doesn't offer it answers `invalid`.
- **`llm_batch`** asks its prompts at once (the host runs them concurrently) and returns the answers in order, raising
  `LLMError` when any prompt failed (the calls that succeeded are still recorded and charged). Batches go to the
  provider in groups of at most 64.
- **`max_tokens`** is about the answer. Gemini counts its thinking against a call's limit, so it is asked to think little
  (`thinkingLevel` `LOW`) and gets 4,096 tokens more for it, on a server and locally. They are charged when used, but
  aren't part of a batch's worst case below.
- **Where it runs.** Server runs, when the server and the workspace allow it (below). Locally (`chaox run`, `chaox mcp`)
  through the environment: `CHAOX_LLM_PROVIDER=openai|anthropic|gemini`, `CHAOX_LLM_MODEL`, the provider's key
  (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` or `GOOGLE_API_KEY`, or `CHAOX_LLM_API_KEY`),
  `CHAOX_LLM_BASE_URL` for OpenAI-compatible servers, `CHAOX_LLM_TIMEOUT` (60 s), `CHAOX_LLM_CONCURRENCY` (8),
  `CHAOX_LLM_MAX_CALLS` (2,000) and `CHAOX_LLM_MAX_TOKENS` (500,000 per run). The standard library speaks HTTP; the key
  goes in a header only and is removed from error messages. In the browser (`sys.platform == "emscripten"`) it raises
  `LLMError("browser", "cx.llm needs a server run ...")`. A **check** never calls a model: answers are placeholders
  (`""`, or the simplest value the schema allows), and the check's first log entry says so.
- **Recording.** Every call that reached a provider (a schema's retry too, and a refused or failed one) is one line of
  `llm.jsonl`, in call order. When a request of a `cx.llm_batch` longer than 64 prompts is answered `cap` or `refused`,
  its prompts not sent yet are recorded too, with that error, without being sent:

  ```json
  {"i": 0, "step": 1, "t": 1.0, "model": "small-model", "prompt_sha256": "…", "prompt": "…(at most 8 KB)",
   "system": "…(at most 8 KB; absent without one)", "response": "…", "input_tokens": 57, "output_tokens": 19,
   "error": {"code": "timeout", "message": "…"}}
  ```

  `step` and `t` are those of the frame the call belongs to; `response` is `null` and `error` present for a failed call.
  `prompt_sha256` is the lowercase hex sha256 of the request as sent: the canonical JSON (keys sorted, no spaces,
  UTF-8) of `{"max_tokens", "prompt", "system", "temperature"}`, the system text including the schema's instructions,
  and `"model"` too when the call named one (so recordings without one replay as before). `model` in the entry is the
  model that answered, as the provider reported it, else the one the call named.
  `run.json` gains `llm` (above). Snapshots (`Recorder.snapshot()`) carry the calls so far.
- **Replay.** `cx.run(..., llm_replay=DIR)` and `chaox run --llm-replay DIR` (a recording's directory, or its `llm.jsonl`)
  answer the k-th call with the recording's k-th entry when their `prompt_sha256` match, errors included (the unsent
  prompts above too, so the replay steps past them as the run did), and raise `LLMError("replay")` on the first call
  that differs or goes past the recording. A replay calls no model, so it also works in Pyodide.

### The server path

```text
child (cx.llm) --socket--> run worker --token--> cloudrunner :WORKER_PORT --signed--> API --> the model (Ai:Llm:Model)
```

1. **Run pod.** The run worker gives the simulation process one end of a socket pair (a check gets none). Each batch is
   a frame (a 4-byte big-endian length, then JSON): `{"system"?, "maxTokens", "temperature"?, "schema"?, "model"?, "prompts": [...]}`
   (`schema`: the structured output's schema above, a JSON object of at most 32 KiB as compact JSON; `model`: the
   call's model id, 1 to 200 printable ASCII characters without spaces); the
   answer is `{"results": [...]}` as below, or `{"error": {"code", "message"}}`. The worker checks each request (shape,
   sizes, at most 64 prompts and 2 MiB), forwards it once, and writes back only the answers' fields; the token, the
   cloudrunner's address and their errors' details never reach the simulation. A broken or oversized frame ends the
   bridge, so the simulation's side sends a batch whose JSON would pass 2 MiB as several requests in order, each as
   large as fits (after a `cap` or `refused` the rest isn't sent and gets that error); a prompt too large for a request
   of its own gets `invalid` without being sent.
2. **Worker → cloudrunner.** `POST /v1/tasks/{task}/llm` with the task's token, the same body (compact JSON, 2 MiB at
   most). The task must be a run whose worker fetched its input and hasn't finished; one batch per task is in flight
   (`429` for another). It answers `200 {"results": [...]}`, or `{"error": message, "code"}` with `403` (`cap`,
   `refused`), `400` (`invalid`), `502` (`unavailable`) or `504` (`timeout`). Only a `429` is retried: a batch costs
   tokens.
3. **Cloudrunner → API.** `POST {CALLBACK_BASE_URL}/runs/{runId}/llm`, for the task's own run id (never one the worker
   names), [signed](#request-authentication), within 300 seconds. Body: the batch plus `"runId"` (it must equal the
   path's). The cloudrunner keeps only the known fields of the answer, one result per prompt, and maps the API's
   problems: `llm-cap` to `cap`; other `402`, `403` and `409` to `refused`; `400` to `invalid`; `504` to `timeout`;
   anything else, `401` and `404` included (a misconfiguration), to `unavailable`.
4. **API.** `POST /api/runs/{runId}/llm` (body at most 4 MiB + 64 KiB: the cloudrunner re-encodes the worker's 2 MiB
   with Go's `encoding/json` without HTML escaping, where only U+2028 and U+2029 grow, to `\u2028`, six bytes for
   three):

   | Answer | When |
   |---|---|
   | `200 {"results": [{"text", "model", "inputTokens", "outputTokens", "error": null, "note"?} \| {"text": null, ..., "error": {"code", "message"}}]}` | One result per prompt, in order. `note` is a sentence for the run's log, which has each once: that the model takes no `temperature`. A prompt's `error.code` is `timeout` (no answer within `Ai:Llm:TimeoutSeconds`), `refused` (the provider refused the server's credentials), `unavailable` or `provider`; the message says what kind of failure it was, the provider's own words go to the log |
   | `401` | A missing or wrong signature, or a timestamp more than one minute off |
   | `400` | The body isn't valid: 1 to 64 prompts of at most 32,000 characters (code points), `maxTokens` 1 to 16,384, `temperature` 0 to 2, `schema` (optional) a JSON object of at most 32 KiB, `runId` the path's; or `model` (optional) isn't `Ai:Llm:Model` or one of `ai.models` (`invalid-request`) |
   | `403` `llm-refused` | `Ai:Llm:Enabled` is off, or `Ai:Provider` is `none`, or the workspace has no member to charge |
   | `402` `feature-not-included` | The run's workspace hasn't the `ai` feature |
   | `404` | No such run |
   | `409` `run-not-active` | The run has ended, isn't a server run, or its usage was closed |
   | `403` `llm-cap` | The batch would pass `Ai:Llm:MaxCallsPerRun`, or its worst case `Ai:Llm:MaxTokensPerRun` (for a test run of the assistant: what the answer's other test runs left of it) |
   | `402` `usage-limit` (and the other usage problems) | The usage meter wouldn't hold the batch's tokens |

   `max_tokens` is cut to `Ai:Llm:MaxOutputTokensPerCall` (without Gemini's thinking), and at most `Ai:Llm:MaxConcurrency` prompts of the batch go
   to the batch's `model` (else `Ai:Llm:Model`) at once, each as a system message and a user message, without tools, and with the batch's `schema`
   as the response format when it has one (structured output, above). A prompt whose temperature or format the model refuses is
   sent again without it, and so is the rest of the batch. The API doesn't start
   unless ceil(64 / `Ai:Llm:MaxConcurrency`) × `Ai:Llm:TimeoutSeconds` is at most 270: a full batch's model calls answer
   within the cloudrunner's 300 seconds with 30 to spare for admitting the batch (the usage meter's reservation) and
   answering. The chart refuses the same values.

**Metering** (`ai_tokens`, [workspaces.md](workspaces.md#usage)). Every quantity below is
`ai_tokens`: each call's input, cached input and output (thinking included) weighed by the model's multipliers
(`Ai:Models`; every weight 1 for `Ai:Llm:Model` unless it is an entry there), rounded up per call
([Charging by kind of token](configuration.md#charging-by-kind-of-token)). A batch is admitted with its calls and worst
case (its prompts at four characters per token times the usage multiplier, plus `maxTokens` each times the output
multiplier) counted against the caps before anything is sent. Tokens are held in blocks reserved with the usage meter: `Ai:Llm:ReserveTokens` (or the batch's
worst case, when more) whenever what is used, in flight and asked would pass what is held; each block is its own
reservation (`llm-run:{runId}:{n}-{random}`), extended by the status poller while the run is active. After the calls,
the batch counts what each used: the provider's report, else four characters per token. A call that brought no
answer is free. When the run ends (any end), its usage is
closed once no batch is in flight (one never counted is free after 10 minutes), the total is committed
against the blocks in order and the rest released, and the run is marked settled only when both its CPU and its tokens
are; the status poller retries both. A batch after the close is `409`. A server run that ended without a batch gets a
closed, empty usage at its settlement, so a first batch still being admitted then is `409` too, and nothing is held
past the settlement.

---

## Status Enums

### Run status

| Value | Description |
|-------|-------------|
| `queued` | Saved and handed to the cloudrunner (or about to be); waiting to start |
| `running` | The simulation is running |
| `completed` | Ran every step, or `done()` stopped it. Has a recording; charged |
| `time_limit` | Stopped at its time limit, keeping what it had. Has a recording; charged |
| `failed` | The simulation raised (`error` is the C1 error). Has a recording up to that point (with no frames if its code didn't load), unless its parameters were refused; charged |
| `canceled` | Canceled by a person. Charged for the time it ran if it had started |
| `error` | No result. `error.phase` `limit`: a limit stopped the code (out of memory, a step past the time limit, an oversized recording), charged. `error.phase` `code`: the code ended its own process without a usable recording (it exited, killed itself or crashed, chaox failing under it included), charged. Otherwise the infrastructure failed (not started, lost, evicted, a broken image, or still going past its time limit; `error.message` says which), not charged |

Statuses only move forward: `queued` → `running` → one of the five ends. Browser runs are recorded already ended
(`completed`, `time_limit` or `failed`).

### Sweep status

| Value | Description |
|-------|-------------|
| `queued` | Saved; no run started yet |
| `running` | Its runs are being started and run |
| `completed` | Every run ended, at least one with a result (`completed` or `time_limit`) |
| `partial` | Stopped early, keeping its results: the usage meter refused a run, or no run of a search gave its goal's number. Runs that were going finish and are recorded |
| `canceled` | Canceled (by a person in the web app or the API, or an agent's `cancel_sweep`); its runs that were going are canceled |
| `failed` | No run had a result, or it couldn't go on (`error` says why) |

Statuses only move forward: `queued` → `running` → one of the four ends (a sweep may end without leaving `queued`).

### Storage

A workspace's data files and recordings take at most its plan's `storage_mb` together, in MiB.

- **What counts:** each data file once per simulation and content, those that only a sweep still has included, and
  everything stored for a run (`Runs.RecordingBytes`: an upload's size, or what is there when a server run ends). A
  [deleted simulation](#deleted-simulations) counts until it is erased.
- **What is refused** (`402` `limit-reached`, `limit` `storage_mb`) is what doesn't fit any more: a data file, a browser run's recording, a fork or
  a class's copy with data files. Nobody knows what a server run will record, so it starts while there is any room, and a
  sweep whose next run is refused ends `partial` with that code. Things under way at the same time may pass the limit together.

Data files, a sweep's exported ones included, and recording files that are sent count towards the plan's `monthly_delivery_mb`, in MiB per calendar month (UTC). Visitors
and [signed links](#signed-file-links) stop there, members at twice as much: `429` `download-limit` with `Retry-After`. A `304` sends
nothing and doesn't count, and `metrics.parquet` counts as the CSV it is made from. Pictures, code, results of sweeps and what a run
reads don't count. A plan without the limit has none.

### Run kind and origin

Kind: `quick`, `batch`, `browser`. Origin: `web`, `mcp`, `ai`.

---

## Refusals

Every error is problem details (RFC 9457): a stable `code`, also in `type`, a `title`, and a sentence for the person in
`detail`. Validation (`400` `invalid-request`) lists each field in `errors`. A plan's or usage's refusal has the account
center's pages in `links`. The codes every app has are in the shared packages' server guide. These are Chaox's own:

| Status | Code | When | Extra members |
|---|---|---|---|
| 400 | `invalid-recording` | An uploaded browser run isn't a recording the API accepts | |
| 400 | `invalid-thumbnail` | A thumbnail isn't a PNG the API accepts | |
| 403 | `fork-not-allowed` | A private simulation would leave its workspace | |
| 403 | `invalid-file-link` | A [signed file or data link](#signed-file-links) is wrong or expired | |
| 403 | `llm-refused`, `llm-cap` | A run may not call a model, or has used its calls ([C18](#the-server-path)) | |
| 404 | `feature-disabled` | The server doesn't have this turned on: server runs, saved runs, data files or AI | |
| 409 | `draft-conflict` | Someone saved or published the draft after this one was opened | |
| 409 | `data-files-limit` | A [data file](#on-the-server-the-api) would take its version past `Data:MaxFiles` or `Data:MaxTotalBytes` | `limit` (`max_data_files`, `max_data_bytes`), `max` |
| 409 | `run-not-ended` | Deleting a run that hasn't ended: cancel it first | |
| 409 | `run-not-active` | A run that has ended calls a model | |
| 409 | `sweep-inputs-changed`, `sweep-inputs-unverified` | The simulation changed while a sweep was made, or a sweep has no kept inputs to download | |
| 411 | `length-required` | A data file or thumbnail without `Content-Length` | |
| 413 | `too-large` | A data file over `Data:MaxFileBytes`, a thumbnail over 256 KiB | |
| 413 | `recording-too-large` | An upload over `Runs:Upload:MaxMegabytes` | `maxBytes` |
| 429 | `check-time-used` | The person's [checks](#server-checks) ran for as long as they may in an hour. With `Retry-After` | |

The rest are `503` with `Retry-After`: another service couldn't do its part, nothing was left half done, and the same request
can be sent again.

| Code | From | Meaning |
|---|---|---|
| `run-not-stopped` | `POST /api/runs/{runId}/cancel`, `POST /api/sweeps/{sweepId}/cancel` | The cloudrunner could not stop the run, so it goes on (a sweep stays canceled) |
| `run-usage-not-settled` | `DELETE /api/runs/{runId}` | A run's usage isn't reported yet. The status poller retries it |
| `recording-not-deleted` | `DELETE /api/runs/{runId}` | Object storage couldn't delete the recording, so the run was kept |
| `file-unavailable` | recording files | Object storage couldn't read the file |
| `data-files-unavailable` | the data file routes, `POST /api/simulations/{id}/fork` | Object storage couldn't store, read, copy or delete a data file. Nothing was changed |
| `checks-busy` | the check endpoints | There was no place for the check in time |
| `check-not-started` | the check endpoints | The check couldn't start in time, so the code didn't run |
| `cloud-runner-unavailable` | the check endpoints | The cloudrunner failed or couldn't be reached |

---

## Notes

- All timestamps are in UTC and formatted as ISO 8601
- Object URIs are `gs://{bucket}/{key}` or `s3://{bucket}/{key}` (see [Storage and Execution Contract](#storage-and-execution-contract))
- UUIDs are lowercase with hyphens
- JSON property names use camelCase (C4's `run.json` and C5 results use snake_case, as the runtime writes them)
