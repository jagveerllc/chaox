---
title: Configuration
description: "Every setting that is Chaox's own: AI, server runs, limits, storage, the cloudrunner and the web server."
---

What every app has, from Accounts and the database to the instance's name and look, is on [Shared settings](shared-settings.md). This page
has the rest.

[Google Analytics](shared-settings.md#google-analytics) is optional and off by default. Set `Analytics:*` only
on the API. The [self-hosting guide](self-hosting.md#google-analytics) lists the events.

The API reads environment variables with `__` in place of `:`, such as `Ai__Provider`. With Helm, use the value in the
third column, or put other non-secret settings under `config.extraAppSettings`. The cloudrunner and the web server have
[variables of their own](#cloudrunner). A wrong value stops the start with a message that names the setting.

## App

| Setting | Default | Helm | Meaning |
| --- | --- | --- | --- |
| `App:PlayerOrigin` | the app's own address | `config.playerOrigin` | A host of its own for the page that runs simulations in the browser ([why](self-hosting.md#the-player-page-on-its-own-origin)), such as `https://player.chaox-usercontent.example`. The web server needs it too, as `PLAYER_ORIGIN` |
| `Features:execution` | `true` | `config.features.execution` | `false` turns off server runs, checks and Chaox AI for everyone, whatever `CloudRunner:*` and `Ai:*` say |
| `ASPNETCORE_ENVIRONMENT` | `Production` | `config.environment` | `Development` adds the API's own pages at `/swagger` |
| `Logging:LogLevel:Default` | `Information` | `config.extraAppSettings` | How much the API logs. Leave `Microsoft.AspNetCore` as it is: at `Information` it would log signed links |

Chaox also has the features `apiKeys`, `mcp` and `connectors`, and `Commerce:Resources:Assistant`, which sells Chaox AI on
its own ([Shared settings](shared-settings.md)).

The pages of the menu, for [`Navigation:Order` and `Hidden`](shared-settings.md#links-and-menus), are `simulations`, `agent-runs`,
`explore` and `notifications`. `Navigation:LandingPage` takes `simulations` or `agent-runs`. Without it, Chaox opens on Simulations.

## AI

Chaox AI writes a simulation, checks and runs it on the server and proposes the code. The provider and the models are set
[as in every app](shared-settings.md#ai). `Ai:Model` must support tool calling, and Vertex AI needs `roles/aiplatform.user`.

| Setting | Default | Helm | Meaning |
| --- | --- | --- | --- |
| `Ai:Agent:MaxModelCalls` | `12` | `config.ai.agent.maxModelCalls` | Model calls for one message, 1 to 100 |
| `Ai:Agent:MaxOutputTokens` | `32768` | `config.extraAppSettings` | The longest answer of one model call, with the model's thinking. Lower it for a model with a small context |
| `Ai:Agent:MaxToolCalls` | `24` | `config.ai.agent.maxToolCalls` | Tool calls for one message, 1 to 200 |
| `Ai:Agent:TimeBudgetSeconds` | `300` | `config.ai.agent.timeBudgetSeconds` | Time for one message with its runs, 30 to 3600 |
| `Ai:Agent:MaxRunSteps` | `2000` | `config.ai.agent.maxRunSteps` | The steps of a test run |
| `Ai:Agent:MaxSweepRuns` | `50` | `config.ai.agent.maxSweepRuns` | The runs that one message's sweeps may start |

### Choosing a model

With entries in `Ai:Models`, people see a menu beside the message box and simulations may name a model:
`cx.llm(..., model="...")`. All use the same provider and key. An entry for `Ai:Model` itself gives it a name and weights.

```yaml
config:
  ai:
    provider: vertex
    model: gemini-helium
    models:
      - id: gemini-4-neon
        name: Gemini 4 Neon
        usageMultiplier: 3
```

### How much a model thinks

Some models think before they write. That takes time and is paid for as output. On the tasks of Chaox's own evaluation,
Gemini Helium did best with `medium`: 40 of 40 simulations were right at the first attempt, in half the time of the
model's own default. With `low` it was faster still, but 3 of 40 had a mistake.

`Ai:ThinkingLevel` is for `Ai:Model`, and `thinkingLevel` on an entry of `Ai:Models` for the others. A model that takes no
such setting refuses the request, so leave it empty for Gemini models before Gemini 3 and others that don't think. Calls
from simulations always ask Gemini for little thinking.

### Charging by kind of token

Providers price input, cached input and output differently. Each entry can weigh them, so that one `ai_tokens` is
whatever you decide, for example an input token of the default model:

```text
(input - cached) x usageMultiplier + cached x cachedInputMultiplier + output x outputMultiplier
```

`usageMultiplier` is 1 by default, and the other two are the same as `usageMultiplier`. The model's thinking counts as
output. When a provider reports no numbers, Chaox counts four characters as a token.

### Model calls from simulations

| Setting | Default | Helm | Meaning |
| --- | --- | --- | --- |
| `Ai:Llm:Enabled` | `false` | `config.ai.llm.enabled` | Server runs may call a model with [`cx.llm`](runs.md#llm-driven-agents). The run never sees the key |
| `Ai:Llm:Model` | `Ai:Model` | `config.ai.llm.model` | Leave empty for the default. An override must exactly match `Ai:Model` or an ID in `Ai:Models`, including case. The server checks this at startup |
| `Ai:Llm:MaxCallsPerRun` | `2000` | `config.ai.llm.maxCallsPerRun` | |
| `Ai:Llm:MaxTokensPerRun` | `500000` | `config.ai.llm.maxTokensPerRun` | Weighted `ai_tokens`, including reservations for calls in progress and model reasoning |
| `Ai:Llm:MaxOutputTokensPerCall` | `1024` | `config.ai.llm.maxOutputTokensPerCall` | Up to 16,384 answer tokens. Gemini and Vertex requests also reserve 4,096 tokens per prompt for reasoning within the run cap |
| `Ai:Llm:MaxConcurrency`, `TimeoutSeconds` | `16`, `60` | `config.ai.llm.maxConcurrency`, `timeoutSeconds` | Calls at once and the time of each. A batch of 64 must fit into 270 seconds |
| `Ai:Llm:ReserveTokens` | `50000` | `config.ai.llm.reserveTokens` | How much usage a run reserves at a time |

## Server runs

| Setting | Default | Helm | Meaning |
| --- | --- | --- | --- |
| `CloudRunner:BaseUrl` | empty | set by the chart when `cloudrunner.enabled` | The cloudrunner. Empty turns server runs and checks off |
| `CloudRunner:TimeoutSeconds` | `30` | `config.extraAppSettings` | The longest wait for an answer |
| `CloudRunner:CheckTimeoutSeconds` | `180` | set by the chart | The longest wait for a check. It needs the cloudrunner's start allowance and check timeout |
| `CallbackAuth:SharedSecret` | | Secret key `callback-shared-secret` | Required. The same as the cloudrunner's `CALLBACK_SECRET`. |
| `Runs:Quick:WaitSeconds` | `25` | `config.extraAppSettings` | How long a request waits for a quick run. Keep it under your proxies' timeouts |
| `Runs:Quick:TimeLimitSeconds`, `CpuMillicores`, `MemoryMb` | `60`, `1000`, `1024` | `cloudrunner.jobs.limits.quick` | What a quick run gets |
| `Runs:Batch:DefaultTimeLimitSeconds`, `DefaultCpuMillicores`, `DefaultMemoryMb` | `600`, `1000`, `2048` | `config.extraAppSettings` | What a batch run gets when it doesn't say, or the most it may ask for if that is less |
| `Runs:Batch:MaxTimeLimitSeconds`, `MaxCpuMillicores`, `MaxMemoryMb` | `3600`, `4000`, `8192` | `cloudrunner.jobs.limits.batch` | The most it may ask for, an hour at most |
| `Runs:Sweeps:MaxRuns` | `10000` | `config.extraAppSettings` | The most runs of a sweep on any plan |
| `Runs:Sweeps:MaxConcurrentRuns` | `8` | `config.extraAppSettings` | The runs one sweep has going at once |
| `Runs:Sweeps:SchedulerIntervalSeconds` | `3` | `config.extraAppSettings` | How often sweeps look for a free slot |
| `Runs:RetentionSweepInterval` | `01:00:00` | `config.extraAppSettings` | How often expired runs, sweeps and deleted simulations are erased |

## Files

| Setting | Default | Helm | Meaning |
| --- | --- | --- | --- |
| `Storage:Provider` | `gcs` | `config.storage.provider` (`s3`) | `s3` or `gcs` |
| `Storage:Bucket` | | `config.storage.bucket` | The bucket, the same as the cloudrunner's. Without one, runs have no recordings |
| `Storage:S3:Endpoint`, `Region`, `ForcePathStyle` | AWS, `us-east-1`, `true` | `config.storage.s3.*` | The S3 store |
| `Storage:S3:AccessKey`, `SecretKey` | the cloud's identity | Secret keys `s3-access-key`, `s3-secret-key` | Both or neither |
| `Runs:Upload:MaxMegabytes` | `30` | `config.extraAppSettings` | The largest recording that the browser may save. Proxies must allow 1 MB more |
| `Data:MaxFiles`, `MaxTotalBytes` | `20`, 100 MiB | `cloudrunner.jobs.maxDataFiles`, `maxDataBytes` | The [data files](data-files.md) of one version. Without the chart, give the cloudrunner's `MAX_DATA_*` the same |
| `Data:MaxFileBytes` | 25 MiB | `config.extraAppSettings` | The largest data file. Raise the proxies' body size with it |

## Cloudrunner

The cloudrunner reads environment variables without `:`. `cloudrunner.*` are Helm values. Set the others under
`cloudrunner.extraEnv`.

| Variable | Default | Helm | Meaning |
| --- | --- | --- | --- |
| `EXECUTOR` | `kubernetes` | | `kubernetes` or, in the standalone image, `process`, which is [no sandbox](self-hosting.md#executors-and-sandboxing) |
| `CALLBACK_SECRET` | | Secret key `callback-shared-secret` | Required. The API's `CallbackAuth:SharedSecret` |
| `CALLBACK_BASE_URL` | `http://backend:8080/api` | set by the chart | The API, with `/api` at the end |
| `STORAGE_PROVIDER`, `STORAGE_BUCKET`, `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE` | | `config.storage.*` | The same store as the API's `Storage:*` |
| `CHECK_TIME_LIMIT_SECONDS`, `CHECK_MEMORY_MB`, `CHECK_CPU_MILLICORES` | `10`, `512`, `1000` | `cloudrunner.jobs.limits.check` | The most a check gets |
| `QUICK_TIME_LIMIT_SECONDS`, `QUICK_MEMORY_MB`, `QUICK_CPU_MILLICORES` | `60`, `1024`, `1000` | `cloudrunner.jobs.limits.quick` | The most a quick run gets |
| `BATCH_TIME_LIMIT_SECONDS`, `BATCH_MEMORY_MB`, `BATCH_CPU_MILLICORES` | `3600`, `8192`, `4000` | `cloudrunner.jobs.limits.batch` | The most a batch run gets |
| `CHECK_TIMEOUT_SECONDS` | `20` | `cloudrunner.checks.timeoutSeconds` | How long a started check may take |
| `MAX_CONCURRENT_CHECKS` | `4` | `cloudrunner.checks.maxConcurrent` | How many checks go at once, at most two of them for one person (one, with fewer than three). As many more may only read code. The rest wait for a place for up to 30 seconds. An installation that anyone can join needs more: 16 is enough for eight people who check at the same moment |
| `CHECK_MINUTES_PER_HOUR` | `10` | `cloudrunner.checks.minutesPerHour` | How long one person's checks may run in an hour, as checks aren't metered. `0` is no limit |
| `JOB_START_ALLOWANCE_SECONDS` | `120` | `cloudrunner.jobs.startAllowanceSeconds` | The time a pod gets to start once a node has it, on top of the time limit. A check waits this long for its pod |
| `RUN_TOKEN_TTL_SECONDS` | `300` | `cloudrunner.jobs.tokenTtlSeconds` | How long a run may still upload after that |
| `RUN_MAX_OUTPUT_MB` | `1024` | `cloudrunner.jobs.maxOutputMb` | The largest recording |
| `MAX_DATA_FILES`, `MAX_DATA_BYTES` | `20`, 100 MiB | `cloudrunner.jobs.maxDataFiles`, `maxDataBytes` | The data files of one run. Not below the API's `Data:*` |
| `JOB_IMAGE`, `JOB_IMAGE_PULL_POLICY` | , `IfNotPresent` | `cloudrunner.jobs.image` | The runtime image, and when a node pulls it |
| `JOB_NAMESPACE` | the release's | `cloudrunner.jobs.namespace` | Where run pods go |
| `JOB_RUNTIME_CLASS_NAME` | `gvisor` (chart) | `cloudrunner.jobs.runtimeClassName` | The sandbox, such as `gvisor` |
| `JOB_SERVICE_ACCOUNT`, `JOB_IMAGE_PULL_SECRETS`, `JOB_TMP_SIZE_MB`, `JOB_TTL_SECONDS` | the default one, none, `64`, `86400` | `cloudrunner.jobs.*` | More about the Jobs. A finished one stays a day |
| `SHUTDOWN_DRAIN_SECONDS` | the longest run | from `cloudrunner.terminationGracePeriodSeconds` | How long a stopping cloudrunner waits for its runs |
| `PROCESS_MAX_CONCURRENCY`, `PROCESS_MAX_QUEUED` | `2`, `100` | | The `process` executor: runs at once and waiting |
| `PROCESS_WORK_DIR`, `PROCESS_KILL_GRACE_SECONDS` | the system's, `10` | | The `process` executor: where runs keep their files, and how long a canceled one gets to end |
| `WORKER_COMMAND` | `/opt/chaox/bin/python -I -m chaox_worker` | | What runs a simulation in the runtime image, started without a shell |
| `PORT`, `WORKER_PORT` | `8080`, `8081` | `cloudrunner.workerPort` | The ports for the API and for runs |
| `WORKER_BIND`, `WORKER_URL` | every address (`process`: `127.0.0.1`), from `POD_IP` | `WORKER_URL` is set by the chart | Where this process listens for runs, and how they reach it |
| `API_MAX_CONNS`, `API_MAX_CONNS_PER_IP`, `WORKER_MAX_CONNS`, `WORKER_MAX_CONNS_PER_IP`, `MAX_CONCURRENT_UPLOADS` | `256`, `32`, `512`, `4`, `8` | | Connections and uploads at once. The API needs more connections with many checks at once, and gets them |

## Web server

The web app's container is nginx on port 8080. The chart sets these.

| Variable | Default | Helm | Meaning |
| --- | --- | --- | --- |
| `API_UPSTREAM` | empty | `frontend.apiUpstream` | Send `/api/` and `/mcp` to this address. Empty when an Ingress does it |
| `PAGE_HEAD_UPSTREAM` | `API_UPSTREAM` | the backend, or `frontend.apiUpstream` | Where nginx gets the [heads of public pages](self-hosting.md#search-engines-and-link-previews), `/robots.txt` and `/sitemap.xml` |
| `PLAYER_ORIGIN` | empty | `config.playerOrigin` | The same as `App:PlayerOrigin` |
| `CSP_CONNECT_SRC` | empty | `frontend.csp.connectSrc` | Origins that the browser may call. It needs the sign-in's, which the chart adds |
| `CSP_FRAME_SRC`, `CSP_SCRIPT_SRC` | empty | `frontend.csp.frameSrc`, `scriptSrc` | More origins for frames and scripts |
| `CSP_EMBED_FRAME_ANCESTORS` | `*` | `frontend.csp.embedFrameAncestors` | Sites that may [embed](self-hosting.md#embedding-simulations-on-other-sites) a public simulation. `'self'` for none |

## Docker Compose

`.env.example` lists the variables of `compose.yaml`: Accounts, secrets, addresses and ports, passwords, and the AI provider. Add
anything else from this page to the service's `environment` in a `compose.override.yaml`.
