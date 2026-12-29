# Chaox CloudRunner

Go service that checks and runs Python simulations on the server ("server runs"). Each check or run is a
Kubernetes Job (or, with docker compose, a subprocess) from the **runtime image**: CPython, the supported
packages at exactly `runtime/packages.json`'s versions, the `chaox` package and the **run worker**
(`worker/`, Python). The run worker talks only to the cloudrunner; the cloudrunner writes recordings to object
storage and calls the backend back.

```
backend --signed POST /check, /run--> cloudrunner :8080 --(executor)--> run pod / process (runtime image)
   ^                                       |   ^                          chaox_worker (holds the token)
   |                                       |   |  token: input, progress,   └─ chaox_worker.child: chaox.run
   +---------signed callback---------------+   +- uploads, finish (:8081)      (user code; no token)
                                           |
                                           +--> object storage: runs/{runId}/run.json, sim.py, ...
```

Request and status JSON (C10) is in [docs/CONTRACTS.md](../docs/CONTRACTS.md#backend--cloudrunner-service-c10).

## API (port `PORT`, signed by the backend)

| Method | Path | |
|---|---|---|
| `POST` | `/check` | `{checkId, personId, source, params?, seed?, static?, data?}`: runs a check (import, setup, one step) and answers its C5 result. Waits up to `JOB_START_ALLOWANCE_SECONDS` (at least `CHECK_TIMEOUT_SECONDS`) for the check's worker to start (`503` with `code` `check-not-started` after), then up to `CHECK_TIMEOUT_SECONDS` (`504` after). `429` without a [place](#places-for-checks) in time, and with `code` `check-time-used` when the person's checks ran for `CHECK_MINUTES_PER_HOUR`. A check that runs out of time or memory still answers a C5 result (`ok: false`, a `limit` problem) |
| `POST` | `/run` | RunRequest: `202 {runId, status: "queued"}`. `400` invalid, `409` the id exists, `503` queue full or shutting down |
| `GET` | `/run/{runId}` | RunStatus; `404` unknown or expired |
| `DELETE` | `/run/{runId}` | Stops the run, no callback: `200` with its final RunStatus (`canceled`, with `startedAt` and `durationSeconds` if it had started, or its end if it ended first) when this replica holds it, else `204`; `404` unknown |
| `GET` | `/health`, `/health/live`, `/health/ready` | Unsigned. Ready turns `503` while the cloudrunner drains |

`data` (C16, in both) lists the simulation version's data files, `[{name, size, sha256, key}]`. Anything but this is
`400`: at most `MAX_DATA_FILES` files and `MAX_DATA_BYTES` together; names by the C16 rule (letters, digits, `.`, `_`,
`-`; flat; not starting with `.`, `_` or `-` nor ending in `.`), each once; sizes from 0; `sha256` lowercase hex; and
each `key` exactly `simulations/<lowercase uuid>/data/<that sha256>`, so a request names no other object. The worker
gets the names, sizes and hashes in its input, never the keys.

Every other request needs the backend's signature ([request
authentication](../docs/CONTRACTS.md#request-authentication)); others get `401`, before their body is read.
The signature covers the body, so a request whose headers look signed (a current timestamp, a 64-hex signature)
has its body read to check it: the port refuses headers over 16 KiB, reads at most 16 bodies (2 MiB each) at
once (`503` after waiting 5 s for one) within 10 s each (`408`), and caps connections per remote address
(`API_MAX_CONNS_PER_IP`, 32) and in all (`API_MAX_CONNS`, 256).

Statuses: `queued`, `running` (the worker fetched its input, or its container runs), `completed`,
`time_limit`, `failed` (the simulation raised; the C1 error is in `error`), `canceled` and `error` (the run
ended without a recording: out of memory, a step past the time limit, evicted, deleted, the worker failed;
`error.message` says which; `phase: "limit"` marks the run's own limits (out of memory, a step past the time
limit, an oversized recording, an eviction for writing more than its disk allows), never infrastructure such
as eviction under node pressure or the pod's deadline; see [How a run ends](#how-a-run-ends)). `completed`,
`time_limit` and `failed` runs have
a C4 recording at `outputUri`, and their status comes from its `run.json`, except a run whose parameters were
refused: `failed` with the error (phase `params`) and no recording, as nothing ran. chaox itself failing (the
worker's exit 3, for example while writing the recording) is `error`, with the exception in the message (phase
`code` once the simulation's code had started, below). `startedAt`, `completedAt` and
`durationSeconds` are the run container's (or process's) own; billing is `cpuMillicores / 1000` cores for
`durationSeconds`.

### Places for checks

Checks are free and anyone can start one, so they are shared out by person (`personId`, whichever workspace a check is
for). `MAX_CONCURRENT_CHECKS` run at once, at most two of them one person's (one, with fewer than three places). As many more of
theirs may wait for a place, and twice `MAX_CONCURRENT_CHECKS` of everyone's: for up to 30 s, or half of the time a check has to start if that
is less. A place that becomes free goes to who has the fewest checks running, then to who came first. Checks that only
read code (`static`) have as many places of their own. One person's checks may run for `CHECK_MINUTES_PER_HOUR`
in an hour, counted from when their worker starts, and that time comes back evenly over the hour.

### How a run ends

A run without a recording is status `error`. `phase: "limit"` (a limit stopped the run's code) and `phase:
"code"` (the run's code ended its own process) mark ends the run itself caused, which the backend charges like any
run; no phase marks infrastructure, which it doesn't.

The simulation process tells the worker when chaox is about to get the simulation's code (`started` on its progress
pipe). From then on, an end without a usable recording is the code's doing as far as the worker can tell: its code can
call `os._exit` with any code, kill itself with any signal, crash in a library it called, or remove or replace its
recording. Before it, the image or the worker failed (chaox not importable, a data file that couldn't be fetched).

| End | `phase` |
|---|---|
| Out of memory: killed at its container's memory limit (Kubernetes `OOMKilled`, or the simulation killed by signal 9) | `limit` |
| A step or `summary()` still running past the time limit by more than `clamp(limit / 10, 5 s, 60 s)` (the worker kills it) | `limit` |
| The recording is larger than `RUN_MAX_OUTPUT_MB` | `limit` |
| Evicted for writing more than its disk allows: the kubelet's message names an `EmptyDir` volume's limit (`/workspace`) or the pod's or container's ephemeral storage limit | `limit` |
| Once its code had started: the simulation killed by any other signal (worker reason `killed`) | `code` |
| Once its code had started: the simulation exited without a usable recording, whatever the exit code (exit 3, chaox failing under it, included), or left a recording that isn't one (worker reason `exited`) | `code` |
| Evicted under node pressure: the kubelet's message starts "The node was low on resource", memory or ephemeral-storage alike | none |
| The pod's deadline passed (start allowance + time limit + token TTL: it couldn't start or upload in time) | none |
| The pod was told to stop (its node was upgraded, repaired or drained): exit code 143 | none |
| The Job was deleted, the worker failed or lost the cloudrunner, or the runtime failed before the simulation's code started (worker reason `internal`) | none |

The kind of eviction comes from the pod's status message, which the kubelet writes; the container's
termination message, which the run itself could write, never decides it.

The backend gets a signed callback (the RunStatus) when a run starts running (one attempt) and when it ends
(retried; not for runs cancelled with `DELETE`), from the same goroutine, so they never cross. Check results
carry `chaox`, the runtime version.

Requests are capped at their kind's limits (`check`, `quick`, `batch`): a run asking for more CPU, memory or
time gets the limit, and its status reports the CPU it got. Asking for none (`0` or null) gets the limit too.

## Worker API (port `WORKER_PORT`, task tokens)

Each check or run gets a one-time token: 256 random bits (`cxr_` + base64url). A Kubernetes task gets it in
`CHAOX_TOKEN` (the pod is its own), with `CHAOX_RUNNER_URL` and `CHAOX_TASK`. A process task gets it on stdin, never in
an environment, written once the worker has made itself non-dumpable (Linux: its `/proc` entries turn
root-owned); a worker that doesn't gets an empty stdin. That keeps the token out of every `/proc/<pid>/environ`
but doesn't make it private from other runs: before the worker turns non-dumpable, another process of the same
user can open its stdin through `/proc/<pid>/fd/0` and read the token later. Process runs aren't isolated from
each other (see Security). The cloudrunner keeps only its SHA-256 and compares
in constant time. The token opens its own task only, and stops working when the task ends (finish, cancel, or
its Job ending) or at `JOB_START_ALLOWANCE_SECONDS` + the time limit + `RUN_TOKEN_TTL_SECONDS` after the worker fetched its input.

| Method | Path (`/v1/tasks/{task}/...`) | |
|---|---|---|
| `GET` | `input` | The task's input, **once** (`409` after): source, params, changes, seed, steps, dt, recordEvery, maxFrames, time limit, memory, CPU, data files (`[{name, size, sha256}]`) |
| `GET` | `data/{name}` | One of the task's data files (C16), after its input (`409` before): exactly its size, streamed from storage (`application/octet-stream`). A name the task doesn't have, or a file gone from storage, is `404`; storage failing before the first byte `502`, after it a cut-off body |
| `POST` | `progress` | `{stepsCompleted}` |
| `PUT` | `files/{path}` | One recording file, with `Content-Length`. Only C4 names: `run.json`, `sim.py`, `metrics.csv`, `logs.jsonl`, `llm.jsonl`, `frames/NNNNNN.cxf.gz` (`400` otherwise). Each file once (`409`, with the code `already-uploaded` when an earlier attempt stored it), within its cap (run.json 4 MiB, sim.py 1 MiB, a frame chunk 64 MiB) and the run's `RUN_MAX_OUTPUT_MB` (`413`). `run.json` goes last: it must be a valid `chaox-run/1` manifest whose listed files were uploaded (`422`), and commits the recording |
| `POST` | `check-result` | A check's C5 result (2 MiB at most) |
| `POST` | `llm` | A run's batch of `cx.llm()` prompts (C18): `{system?, maxTokens, temperature?, model?, schema?, prompts}` (1 to 64 prompts of at most 32,000 characters, `maxTokens` 1 to 16,384, 2 MiB at most). Forwarded to the API's `POST {CALLBACK_BASE_URL}/runs/{runId}/llm` for the task's own run, signed like the backend's requests, and answered `{results: [{text, model, inputTokens, outputTokens} \| {error: {code, message}}]}`. One batch per task at a time (`429` otherwise). Refusals answer `{error, code}`: `403` `cap` or `refused` (the API's caps, AI off, not in the plan, no budget, the run ended), `400` `invalid`, `502` `unavailable`, `504` `timeout`. Checks get `400` |
| `POST` | `finish` | `{exitCode, error?, reason?, message?, signal?}`: the worker's last request |

Wrong, expired or revoked tokens, and unknown tasks, all get the same `401`, before any request body is read.
The worker port refuses headers over 8 KiB, gives bodies a read deadline (15 s; uploads 30 s plus a second per
256 KiB), caps connections per remote address (`WORKER_MAX_CONNS_PER_IP`) and in all (`WORKER_MAX_CONNS`), and
stores `MAX_CONCURRENT_UPLOADS` files at once. The cloudrunner sets `GOMEMLIMIT` to 90% of its container's
memory limit. Workers reach the replica that
started them at `WORKER_URL`, by default this pod's own IP (`POD_IP`) in Kubernetes, so run pods need no DNS
and each replica serves its own tasks. The API port isn't reachable from run pods (chart network policies).

A run that ends without committing a recording has whatever it uploaded removed. Any replica (or this one
after a restart) reports a finished run from its Job's annotations and the `run.json` in object storage; the
backend's status polling covers lost callbacks. A transient error reading that manifest returns `502` and
the API polls again. On `SIGTERM` the cloudrunner stops taking new tasks and keeps
serving its running ones for up to `SHUTDOWN_DRAIN_SECONDS` (the chart sets the pod's grace period to match).

## Run worker

`worker/` (`chaox_worker`, AGPL-3.0-only, standard library only) is the runtime image's entrypoint. It makes
itself non-dumpable before anything else, reads its variables (and the token from stdin when the environment
has none), fetches the input, and
runs the simulation in a **child process** (`python -s -P -m chaox_worker.child`) whose environment is built
from scratch: no token, no cloudrunner address, `PYTHONHASHSEED=0`, BLAS threads sized to the task's CPU. The
child calls `chaox.check` or `chaox.run` (with the run's `time_limit`, checked between steps, `max_frames`, and
`max_recording_bytes` at most the output limit: a bigger recording fails the run with chaox's `limit` error, its
recording kept), which streams the recording to `/workspace/out` as it goes. A task with data files (C16) gets them
first: before the child exists, the worker fetches each one (`data/{name}`) into a fresh `/workspace/data/`, each file
created with `O_EXCL|O_NOFOLLOW` under the directory's descriptor, never more than its size, checks its sha256, makes
it and then the directory read-only, and passes the directory to chaox as `data_dir`; a file that can't be fetched or
doesn't match ends the task (`internal`, saying which file) before any user code runs. While the simulation runs, the worker forwards progress, serves
the run's `cx.llm()` calls over a socket pair it hands the child (length-prefixed JSON; it checks each batch and
sends it on to `llm` with the token, so the child gets answers, never the token or an address; a check gets no
socket), kills a step or `summary()` still running past the time limit plus a grace period
(`clamp(limit / 10, 5 s, 60 s)`; a check gets no grace), reports a simulation killed by a signal (`killed`) or
that ended without a usable recording (`exited` once its code had started, `internal` before; see
[How a run ends](#how-a-run-ends)), uploads the C4 files only (`llm.jsonl` too when the run called a model; run.json last) and finishes. It reads what the simulation wrote through
directory descriptors taken before the simulation started, with `O_NOFOLLOW`, accepting only regular files
(`fstat`) at their size then, so a simulation can't swap a recording file for a link to a secret. Exit codes follow the chaox CLI: 0
completed or time_limit, 1 failed, 2 parameters refused, 3 internal error. With the process executor it also
caps the child's address space at the run's memory (`RLIMIT_AS`). The child starts a separate session,
sets limits before running user code, and the worker kills its process group and every other process it left behind, also one
in a session of its own, before uploading the recording. SIGTERM or SIGINT stops it (the Job was deleted,
the run cancelled); on Linux it takes them with `sigwaitinfo` and ignores one the simulation sent (the sender is
neither outside the container, pid 0, nor its parent, the process executor), since the simulation runs as the same
user and in Kubernetes the worker is its container's PID 1: otherwise its code could end its run as if the platform
had stopped it.

## Configuration

| Variable | Default | |
|---|---|---|
| `PORT` | `8083` | The API. The images set `8080` |
| `WORKER_PORT` | `8081` | The worker API |
| `WORKER_BIND` | all interfaces; process executor `127.0.0.1` | Address the worker API listens on |
| `WORKER_URL` | `http://$POD_IP:$WORKER_PORT`; process executor `http://127.0.0.1:$WORKER_PORT` | How tasks reach the worker API. Kubernetes needs `POD_IP` (downward API) or this |
| `WORKER_COMMAND` | `/opt/chaox/bin/python -I -m chaox_worker` | The task's command in the runtime image, started without a shell |
| `VERSION` | `dev` | |
| `EXECUTOR` | `kubernetes` | `kubernetes` or `process` (not a sandbox) |
| `CHECK_` / `QUICK_` / `BATCH_TIME_LIMIT_SECONDS` | `10` / `60` / `3600` | Limits per kind; requests are capped at them |
| `CHECK_` / `QUICK_` / `BATCH_MEMORY_MB` | `512` / `1024` / `8192` | Kubernetes requests half and limits the full amount |
| `CHECK_` / `QUICK_` / `BATCH_CPU_MILLICORES` | `1000` / `1000` / `4000` | Same; billed as reported in `cpuMillicores` |
| `CHECK_TIMEOUT_SECONDS` | `20` | How long `POST /check` waits for the result once the check's worker started |
| `MAX_CONCURRENT_CHECKS` | `4` | Checks at once, and as many that only read code; with the process executor, their own process slots |
| `CHECK_MINUTES_PER_HOUR` | `10` | How long one person's checks may run in an hour (`0`: no limit) |
| `RUN_MAX_OUTPUT_MB` | `1024` | The most one run may upload |
| `MAX_DATA_FILES`, `MAX_DATA_BYTES` | `20`, `104857600` | The most data files (C16) one check or run may get, and bytes of them together (0 to 1000; 0 to 10 GiB). Run pods' `/workspace` gets room for them on top of the recording |
| `RUN_TOKEN_TTL_SECONDS` | `300` | How long after its deadline a task's token still works |
| `JOB_START_ALLOWANCE_SECONDS` | `120`; process `10` | Start-up time on its node (the image pull) on top of the time limit; how long a check waits for its worker to start (at least `CHECK_TIMEOUT_SECONDS`) |
| `JOB_RUNTIME_CLASS_NAME` | | RuntimeClass of run pods, for example `gvisor` |
| `JOB_TMP_SIZE_MB` | `64` | The tmpfs at `/tmp` in run pods |
| `JOB_TTL_SECONDS` | `86400` | Job `ttlSecondsAfterFinished`; how long finished statuses are kept |
| `SHUTDOWN_DRAIN_SECONDS` | Kubernetes: batch limit + allowance + token TTL; process `0` | How long a stopping cloudrunner waits for its tasks |
| `JOB_NAMESPACE`, `JOB_IMAGE`, `JOB_IMAGE_PULL_POLICY`, `JOB_IMAGE_PULL_SECRETS`, `JOB_SERVICE_ACCOUNT` | its own namespace, (required), `IfNotPresent`, , the namespace's default | Where Jobs run, the runtime image and how it is pulled (comma-separated Secret names), and the service account of run pods |
| `API_MAX_CONNS_PER_IP`, `API_MAX_CONNS` | `32`, `256`; more when `6 × MAX_CONCURRENT_CHECKS + 8` is | Open API-port connections per remote address and in all |
| `WORKER_MAX_CONNS_PER_IP`, `WORKER_MAX_CONNS`, `MAX_CONCURRENT_UPLOADS` | `4` (process: `2 × (PROCESS_MAX_CONCURRENCY + 2 × MAX_CONCURRENT_CHECKS) + 2`), `512`, `8` | Worker-port connections per address and in all; recording files stored at once |
| `PROCESS_MAX_CONCURRENCY`, `PROCESS_MAX_QUEUED`, `PROCESS_WORK_DIR`, `PROCESS_KILL_GRACE_SECONDS` | `2`, `100`, temp, `10` | Process executor. Tasks inherit only `PATH`, `LANG`, `LC_ALL` and `TZ` |
| `CALLBACK_BASE_URL` | `http://backend:8080/api` | Prefix for relative `callbackUrl` values (default `/runs/{runId}/callback`); absolute ones must have its origin |
| `CALLBACK_SECRET` | (required) | Checks the backend's signatures and signs callbacks. Never passed to tasks |
| `STORAGE_PROVIDER`, `STORAGE_BUCKET` (required), `S3_*` | | See [shared/go](../shared/go/README.md#storage-configuration). Only the cloudrunner uses them |

RBAC with `EXECUTOR=kubernetes` (the chart renders it), in `JOB_NAMESPACE` for the cloudrunner's service
account: `jobs` (batch) `create`, `get`, `list`, `watch`, `delete`; `pods` `get`, `list` (a Job's pod for its
start, end, exit code and messages). Run pods need none, and their service account's token isn't mounted.

Kubernetes run pods: the runtime class when set, non-root (uid 65532), read-only root filesystem with a
`/workspace` emptyDir sized for the recording and a tmpfs `/tmp`, all capabilities dropped, no privilege
escalation, seccomp `RuntimeDefault`, no service-account token, no service links, CPU and memory requests and
limits, and an active deadline of start allowance + time limit + token TTL, which starts when a node takes the pod.
Before that a run waits: for a node, or for room in the namespace's quota. The API ends one that waits for 30 minutes.

## Development

Run the unit tests from the repository root. Keep the following commands in the same shell in
`cloudrunner/`.

```bash
cd cloudrunner
go test -race ./...                     # includes the API with fake workers
(cd worker && uv run pytest)            # worker tests with a stand-in chaox
```

For the end-to-end tests and local service, install the worker and runtime together in a temporary
Python 3.14 environment. Choose a path without spaces for the worker command.

```bash
venv="$(mktemp -d)/venv"
uv venv "$venv" --python 3.14
uv pip install --python "$venv/bin/python" --require-hashes -r ../docker/runtime/requirements.txt
uv pip install --python "$venv/bin/python" --no-deps ../runtime ./worker
CHAOX_E2E_PYTHON="$venv/bin/python" go test -run E2E ./internal/api
```

To run the service alongside the [API and MinIO from the local setup](../CONTRIBUTING.md#running-services-from-source),
use the development defaults below. This starts the API for the backend on port 8083 and the worker
listener on loopback port 8081. **Only run trusted code.** The process executor runs Python as your user.
Keep these credentials and ports on your development machine.

```bash
EXECUTOR=process WORKER_COMMAND="$venv/bin/python -I -m chaox_worker" \
  CALLBACK_BASE_URL=http://localhost:5080/api CALLBACK_SECRET=chaox-dev-callback-secret \
  STORAGE_PROVIDER=s3 STORAGE_BUCKET=chaox S3_ENDPOINT=http://localhost:9000 \
  S3_ACCESS_KEY_ID=minioadmin S3_SECRET_ACCESS_KEY=minioadmin \
  go run ./cmd/cloudrunner
```

For a complete Compose stack, run the signed check, run and cancel smoke test from `cloudrunner/`
with `docker compose exec -T cloudrunner /opt/chaox/bin/python -I - < scripts/smoke.py`.

Images (from the repository root): `docker build -f docker/cloudrunner.Dockerfile .` (the service, distroless)
and `docker build -f docker/runtime.Dockerfile --target runtime .` (run pods) or `--target
cloudrunner-standalone` (compose).

## Security

Every server run is arbitrary Python. With the Kubernetes executor each check and run is its own pod with the
isolation above; the chart adds a default-deny NetworkPolicy so run pods reach only the cloudrunner's worker
port, and recommends a gVisor runtime class. Run pods hold one token for their own task and nothing else: no
storage credentials, no callback secret, no Kubernetes token. Inside the pod the token stays with the worker;
the simulation runs in a child process that can't read it. A run's code can at most affect its own run (for
example, make its own run report a different status); it can't reach other runs, storage or the backend.

**The process executor is not a sandbox**: simulations run as the cloudrunner container's user. The cloudrunner
is non-dumpable (other processes of that user can't read its environment or memory) and never follows a link a
task leaves in its workspace; tasks inherit no credentials; compose locks the container down. But runs aren't
isolated from each other (a run can read another's workspace, and race its worker for its token, above), and
simulations reach whatever the container can on the network, including this API on loopback (signed requests
only). Use it only for trusted users; see
[docs/self-hosting.md](../docs/self-hosting.md#executors-and-sandboxing).
