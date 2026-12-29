---
title: Self-hosting
description: "Run Chaox next to Accounts with Helm or Docker Compose: server runs and their isolation, object storage, secrets, traffic, AI, backups and upgrades."
---

Chaox is a web app (nginx), an API, one PostgreSQL database, a bucket for recordings and the **cloudrunner**,
which runs simulations on the server. It needs a running Accounts installation, which signs people in and keeps
their workspaces, plans and usage. This page is about what only Chaox needs.

Every server run is **Python that a user wrote**. Before you let anyone in, read
[Executors and sandboxing](#executors-and-sandboxing).

## Prepare Accounts

Accounts can set this up from [one file](shared-settings.md#one-file-for-the-whole-installation) that describes the whole
installation. It also writes the Helm values below, or a Compose file for a single server. Without that file, add Chaox to its
catalog and create the clients `chaox` and `chaox-service`, [as for every app](shared-settings.md#prepare-accounts).

A second Chaox next to the same Accounts has a name of its own in `Instance:Id`, which takes the place of `chaox` in
both client names.

## Images

There are no public images yet. Build them from a checkout, push them to a registry that your cluster can read and
install the chart from the same checkout:

```bash
(
  set -e
  : "${REGISTRY:?Set your registry host and base path}"
  TAG=$(git rev-parse --short HEAD)
  build() {
    docker build -f "docker/$1.Dockerfile" -t "$REGISTRY/images/chaox-$1:$TAG" "${@:2}" .
    docker push "$REGISTRY/images/chaox-$1:$TAG"
  }
  build backend
  build frontend
  build cloudrunner
  build objstore
  build runtime --target runtime
  printf 'Image tag: %s\n' "$TAG"
)
```

| Image | What it is |
|---|---|
| `chaox-backend` | The API and the migrations |
| `chaox-frontend` | nginx with the web app and the player page |
| `chaox-cloudrunner` | Starts a Kubernetes Job for each check and server run |
| `chaox-runtime` | The pod of one check or run: Python, the supported packages, `chaox` and the run worker |
| `chaox-objstore` | Creates the bucket of the bundled MinIO |
| `chaox-cloudrunner-standalone` | Compose only: the cloudrunner with the runtime inside |

## Helm

You need Kubernetes 1.27 or later, Helm 3.8 or later, permission to create Roles, a network plugin that enforces
NetworkPolicies and a sandboxed runtime class such as gVisor. Save the example as `my-values.yaml`.
Replace the hosts, network ranges and runtime class with your own. Set `image.tag` to the tag printed by the build.
Create the `chaox` namespace and its [Secret](#secrets) before installing the chart.

```yaml
global:
  imageRegistry: registry.example.com
image:
  repositoryPrefix: images
  tag: "X.Y.Z"
config:
  publicUrl: https://chaox.example.com
  playerOrigin: https://player.chaox-usercontent.example
  accounts:
    url: https://account.example.com
    apiUrl: http://accounts-api.accounts.svc:8080
    issuer: https://login.example.com/realms/example
  storage:
    provider: s3
    bucket: chaox-artifacts
    s3:
      endpoint: https://s3.example.com
  forwardedHeaders:
    knownNetworks: [10.0.0.0/8]       # your ingress controller's pod range
secrets:
  existingSecret: chaox-secrets
postgresql:
  enabled: false
externalDatabase:
  host: postgres.example.internal
  sslMode: Require
minio:
  enabled: false
cloudrunner:
  jobs:
    namespace: chaox-runs
    runtimeClassName: gvisor
jobNamespaces:
  create: true
networkPolicy:
  enabled: true
  ingressFrom:
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: ingress-nginx
ingress:
  enabled: true
  className: nginx
  annotations:
    nginx.ingress.kubernetes.io/proxy-body-size: 32m
    nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
    nginx.ingress.kubernetes.io/proxy-buffering: "off"
  hosts: [chaox.example.com]
  tls:
    - secretName: chaox-tls
      hosts: [chaox.example.com, player.chaox-usercontent.example]
```

```bash
helm install chaox ./charts/chaox --namespace chaox --wait --values my-values.yaml
helm test chaox --namespace chaox
```

`charts/chaox/values.yaml` explains the chart values. See [Shared settings](shared-settings.md) and
[Configuration](configuration.md) for the app settings. Without
`postgresql.enabled: false` and `minio.enabled: false` the chart runs a PostgreSQL and a MinIO of its own. They have
one pod, no backups and are for a trial only.

## Docker Compose

Use Docker Engine 25 or later and Compose 2.20.2 or later for the health checks' startup interval.
The Dockerfiles restore the shared packages as they build the images from your checkout.

```bash
test -e .env || cp .env.example .env
```

Set the Accounts addresses, the `chaox-service` secret and your own secrets in `.env`.
On an existing installation, keep the current credentials when adding new settings.

```bash
docker compose up --build --wait
```

Open `http://localhost:8080`. The stack holds PostgreSQL, MinIO, the API, the web app and a cloudrunner that runs
simulations **without a sandbox**, so use it alone or with people you trust with the machine. Everything listens on
this computer only. Before you set `BIND_ADDRESS` to share it, put a proxy with TLS in front and change
`POSTGRES_PASSWORD` and `MINIO_ROOT_PASSWORD`. To turn server runs off, set `CLOUDRUNNER_URL=` (empty). Simulations then run in
the browser only.

## Secrets

The chart reads one Secret (`secrets.existingSecret`). A key that your settings need must be there, or pods stay in
`CreateContainerConfigError`. The notes that `helm install` prints list the keys you need.

| Key | What it is |
|---|---|
| `signing-secret` | Signs links that work without signing in, 32 characters or more: `openssl rand -hex 32` |
| `previous-signing-secret-0` to `-2` | Optional: the signing secrets from before, while links made with them should work |
| `callback-shared-secret` | Signs the requests between the API and the cloudrunner: `openssl rand -hex 32` |
| `accounts-client-secret` | The secret of `chaox-service` in Accounts |
| `database-password` | The database's password |
| `s3-access-key`, `s3-secret-key` | The bucket's keys. Leave both out to use the cloud's own identity |
| `ai-api-key` | The AI provider's key (Gemini and Anthropic, optional for OpenAI-compatible servers) |

Whoever holds `callback-shared-secret` can start, read and end runs. It never reaches a run. To rotate it, change the
Secret and restart the API and the cloudrunner together.

By default the API and cloudrunner sign requests over HTTP. A signature authenticates the request but leaves the
body visible on the network and permits replay during the one-minute clock window.

### Encrypt API and cloudrunner traffic

If you use Cloud Service Mesh or Istio with sidecars, you can set `cloudrunner.meshMtls: true` in your Helm values.
Use a mesh version supporting the v1 security and networking APIs, URI templates and `notServiceAccounts`.
Enroll the API and cloudrunner workloads in the mesh first. Give them distinct, dedicated Kubernetes service
accounts. Keep sidecars out of the sandboxed run Jobs. Allow mesh control-plane and certificate traffic in your
network policies, enable health probe rewriting and verify both proxies are ready before enforcing the policies.

The chart then requires mutual TLS for requests to the cloudrunner API, and restricts run callbacks and model
requests to the cloudrunner's authenticated identity. It leaves the separate run worker port and the public API
unchanged. HMAC signatures remain required. Check the mesh telemetry for mutual TLS on a test run and its
callback. A request from a different service account must be denied before reaching either internal endpoint.
This setting requires a working mesh. It does not install one.

### Before upgrading an existing database

The unique secret link migration stops if a previous race created multiple active sharing links to
the same draft, run or sweep. Find affected items without printing secret addresses with this query.

```sql
SELECT "SimulationId", "RunId", "SweepId", count(*)
FROM "SecretLinks" WHERE "ClassId" IS NULL
GROUP BY "SimulationId", "RunId", "SweepId" HAVING count(*) > 1;
```

If it returns any rows, ask the simulation editors to review the sharing links on the previous
version, keep the intended one and turn off any extras before retrying the migration.
The migration never chooses which public address to revoke.

## Executors and sandboxing

The cloudrunner has two ways to run a simulation:

| | `kubernetes` (Helm) | `process` (Compose) |
|---|---|---|
| Where the code runs | A Job of its own for each check or run | A process inside the cloudrunner's container |
| Isolation | Not root, read-only filesystem, no capabilities, no service account token, limits on CPU, memory and time, its own network policy, and gVisor when `cloudrunner.jobs.runtimeClassName` is set | **None beyond the container** |
| Secrets in the run | None. A one-time token opens only its own input and uploads | None in its environment, but see below |
| Use it for | Everyone | Yourself or a team you trust |

**With the process executor**, a run can read and change other runs' files, use the CPU and memory they need, leave
processes behind and reach whatever the container reaches: the internet, the API and MinIO, whose root password is
the default until you change it. It can't read the callback secret or the storage keys, and it can't reach the
database.

**With the Kubernetes executor**, a run's code can make its own run fail or report nonsense. It can't reach other
runs, the bucket, the API, the database or the cluster. Two things are up to you:

- **Install a sandbox.** The chart defaults to `cloudrunner.jobs.runtimeClassName: gvisor`. Without a matching
  RuntimeClass, server runs cannot start. Only in an isolated environment where you trust every user and their
  code, you can clear that value and set `cloudrunner.jobs.allowUnsandboxed: true` to share the node's kernel.
  On GKE, create a node
  pool with GKE Sandbox and use `gvisor`. Elsewhere, install gVisor (`runsc`) or Kata Containers on the nodes and
  create the RuntimeClass. To start runs in seconds, keep a sandbox node warm with a low-priority placeholder pod.
- **Check that your network plugin enforces NetworkPolicies** (Calico, Cilium and GKE Dataplane V2 do). One that
  doesn't ignores them silently.

A run stops between steps when its time limit has passed and keeps what it recorded. A step that never returns is
killed, as is a run that uses more memory than it asked for. `cloudrunner.jobs.limits` sets the most a check, a quick
run and a batch run may ask for.

## Run pods: namespace, roles and network

Give run pods a namespace of their own (`cloudrunner.jobs.namespace`, with `jobNamespaces.create` to let the chart
create it) and keep nothing else in it. The cloudrunner may create Jobs there, and a Job can mount any Secret of its
namespace. In the release's namespace, which is the default, that would include Chaox's own. Pull secrets
(`global.imagePullSecrets`) must exist in both namespaces, and `jobNamespaces.resourceQuota.runs` caps what all
runs together may use.

The chart gives the cloudrunner a Role in that namespace: create, read and delete Jobs, and read pods. With
`rbac.create: false`, create the same yourself.

Run pods always get a default-deny NetworkPolicy. They accept no traffic and reach only the cloudrunner's worker
port: no DNS, no internet, no metadata server. `networkPolicy.runJobs.extraEgress` opens more, for untrusted code too.
`networkPolicy.enabled` adds policies for the other pods:

| Pods | May receive from | May reach |
|---|---|---|
| Web app | `ingressFrom`, or anyone | DNS, the API |
| API | The web app, `ingressFrom`, the cloudrunner | DNS, PostgreSQL, the cloudrunner, the bucket, the internet (`allowExternalEgress`: AI, sign-in) |
| Cloudrunner | The API, run pods on the worker port | DNS, the Kubernetes API (`kubeApiServerEgress`), the bucket, the API |
| Bundled PostgreSQL and MinIO | The API, the migration Job and, for MinIO, the cloudrunner | Nothing |

The chart can't know where your cluster's Kubernetes API and your bucket are, so by default the cloudrunner may reach any address
on their ports (TCP 443 and 6443, and the bucket's). Run pods never can. To close it, name both: the API server's address
(`kubectl get endpoints kubernetes`) and the store's. With only one of them, port 443 stays open to every address.

```yaml
networkPolicy:
  kubeApiServerEgress:
    - to: [{ ipBlock: { cidr: 10.0.0.2/32 } }]
      ports: [{ protocol: TCP, port: 443 }]
  storageEgress:
    - ipBlock: { cidr: 203.0.113.0/24 }
```

If Accounts runs in the same cluster, add a rule for its namespace and port to `networkPolicy.extraEgress`.

A run belongs to the cloudrunner pod that started it. A stopping pod takes no new runs and waits for its own to end
(`cloudrunner.terminationGracePeriodSeconds`). If one crashes, its runs end with an error.

A run has one try. A PodDisruptionBudget keeps Kubernetes from moving it, so draining a node waits for the runs on it, an
hour at most.

## The player page on its own origin

In the browser, a simulation runs in the player page: a sandboxed iframe with no access to the app's cookies or
storage. For a public installation, also serve that page from a host outside the app's domain
(`config.playerOrigin`, in Compose `PLAYER_ORIGIN`). A flaw in a browser's sandbox then lands on a site that holds
nothing. The chart routes the host's `/player` to the web app. You add the certificate. Behind your own proxy, send
that host to the web app too.

## Object storage

Recordings, data files, thumbnails and sweep results share one bucket. Runs never get its keys, and browsers never
talk to it, so it needs no CORS rules.

- **S3 and compatible stores**: `config.storage.provider: s3`, the bucket, the endpoint (empty for AWS) and the
  region.
- **Google Cloud Storage**: `provider: gcs` with workload identity. Annotate `serviceAccount` and
  `cloudrunner.serviceAccount`, grant both `roles/storage.objectAdmin` on the bucket, and set
  `networkPolicy.allowMetadataServer: true`.

Don't add a lifecycle rule that deletes objects. Chaox deletes a recording when the plan's `run_retention_days` has
passed, and everything else with the simulation, sweep, Team or account it belongs to. Simulations are kept for 30 days
after someone deletes them, so that they can be restored.

## Database and migrations

Chaox needs PostgreSQL 16 or newer and a user that owns its database. With an external database the
chart applies migrations in a Job before each install and upgrade. The Job gets only the database settings, and runs as a
service account of its own that has no annotations: `database.migrationJob.serviceAccount.name`, by default `chaox-migrate` for
a release named `chaox`. The Secret must exist before the release does. With the bundled PostgreSQL and in
Compose, the API migrates when it starts. For a proxy such as the Cloud SQL Auth Proxy, use `backend.extraContainers`
and `database.migrationJob.initContainers`.

## Proxies and rolling updates

- Send `/api`, `/mcp` and `/.well-known/oauth-protected-resource` to the API and everything else to the web app. The
  chart does this for an Ingress and for a Gateway API `HTTPRoute`. Never route the health checks.
- Pass the client's address on in `X-Forwarded-For`, as every common proxy does. The API answers what came through a proxy with
  `404` on the two addresses that only the cloudrunner calls (`/api/runs/{id}/callback` and `/llm`). So the cloudrunner must
  reach the API itself, without such a proxy between them.
- Don't buffer responses, and allow them to stay open: Chaox AI and MCP stream their answers.
- Allow request bodies of 32 MB for saved runs and data files, and headers of 32 KB for access tokens
  (ingress-nginx: `large-client-header-buffers: "4 32k"`).
- List your proxies in `config.forwardedHeaders.knownNetworks`. Rate limits use the client's address. Google
  Cloud's load balancer adds two entries, so list its ranges and the forwarding rule's address and read two:

  ```yaml
  config:
    forwardedHeaders:
      knownNetworks: [35.191.0.0/16, 130.211.0.0/22, 203.0.113.10/32]   # last: your forwarding rule's address
      forwardLimit: 2
  ```

- Leave query strings out of your proxy's logs. Links to recordings are signed there and work for 15 minutes.
- A stopping pod keeps answering for `shutdownDelaySeconds` (60) while the load balancer stops sending it requests,
  and a new pod must be ready for `minReadySeconds` (30) before an old one stops. The wait needs Kubernetes 1.30 or
  later. Leave room in the database's connection limit for one more API pod.

### Embedding simulations on other sites

**Embed** on a public simulation copies an `<iframe>` of `/embed/{id}`, the only page that other sites may frame. By
default any site may. To allow only some, list them in `frontend.csp.embedFrameAncestors`
(`CSP_EMBED_FRAME_ANCESTORS` of the web app's container in Compose), or `'self'` for none. Don't add an `X-Frame-Options` header to `/embed/` in
your proxy.

### Search engines and link previews

A link to a public simulation shows its name, description and picture on other sites, and sites that speak oEmbed show the
simulation itself. `/robots.txt` and `/sitemap.xml` lead search engines to every public simulation and keep them out of
people's own pages. nginx asks the API for all of it, inside the cluster.

## AI

Chaox AI is off until you choose a provider. The model must support tool calling, and the agent needs server runs to
test what it writes.

| Provider | Values | Key |
|---|---|---|
| Gemini API | `config.ai.provider: gemini` | `ai-api-key` |
| Anthropic | `config.ai.provider: anthropic`, `config.ai.model` | `ai-api-key` |
| OpenAI-compatible | `config.ai.provider: openai`, `config.ai.baseUrl`, `config.ai.model` | `ai-api-key` if the server wants one |
| Vertex AI | `config.ai.provider: vertex`, `config.ai.projectId`, `config.ai.location` | Workload identity on `serviceAccount` |

`config.ai.models` lets people [choose between models](configuration.md#choosing-a-model). `config.ai.llm.enabled`
lets simulations call a model with `cx.llm`. Every call counts towards the workspace's usage in Accounts.

## Demo simulations

`scripts/seed-demos.py` publishes the examples that ship with Chaox in one of your workspaces, so that the gallery
isn't empty. It needs Python 3 and an access token of a person who can edit that workspace. An API key can't publish.

Use a dedicated demo workspace. The script matches simulations by name and makes each match public,
even if its code hasn't changed. It can overwrite a draft and delete draft data files the example
doesn't use. Published versions keep their files. Two simulations with the same name stop the import.

Three default examples have [guides](features.md#sharing-and-versions) with runs and sweeps.
The first import runs these on the server and counts toward the workspace's usage, even with AI off.
Set `CHAOX_TOKEN` in your environment and replace `demos` with the team's workspace slug. Preview the changes first.

```bash
python3 scripts/seed-demos.py --url https://chaox.example.com --workspace demos --dry-run
```

Review the list and repeat without `--dry-run` to publish. Add `--only bank_queue` to publish just the
[getting started example](getting-started.md#compare-a-bank-queue). Repeat the preview after an upgrade.
The script publishes a new version when the source code or data files differ from the last published version.

With [AI configured](#ai), add `--include-llm` for examples that call a language model, including the town meeting
guide. If your access token expires, run the script again with a new one, and it goes
on where it stopped. If your plans delete runs after a while, run the script again to bring them back.

## Operator cutover

Upgrade the API, worker and browser together. Two more variables, set on the backend and the worker, are off by default:

- `AdministrationSupport__SendCopies=true` sends reviewers a copy of what was reported, and the picture, browser logs and
  page of a bug report. Without it they get the title and ID of an item, and only the text of a bug report.
- `AdministrationSupport__AllowPrivateHttp=true` accepts an `http` origin. Use it only inside a cluster whose network
  policy admits nobody but the apps.

Configure independent `Support.Review` and `Support.Ownership` credentials for workspace-backed cases.
Check that an independent reviewer can see the queue and a current owner can discover the decision and
appeal. Use a unique queue key of 32–64 random bytes encoded in single-line Base64. The selected queue
also receives bug reports. Isolate the database and all public serving paths during feed replay.
Before reopening traffic, verify the final feed acknowledgement and the actual visibility of every item.

Accounts handles reports by default. Wait for a matched release of Accounts, Administration and the shared
runtime supporting `AdministrationSupport` before switching. Freeze prior writers, drain pending notices, transfer
the final authorized records and reconcile every restriction and appeal. Keep a staffed fallback during the transfer.

- On the private queue use the exact instance ID and the kinds `simulation` and `comment`. Put
  `AdministrationSupport__Enabled=true`, `AdministrationSupport__Origin` and both indexed
  `AdministrationSupport__ItemKinds` on the backend. Reference a dedicated Secret for
  `AdministrationSupport__ServiceKey`. Use a private HTTPS origin. Keep all operator credentials and customer
  code outside the same runtime. Never add a key to a runner, user job or player.
- Warm the gallery and sitemap before hiding a synthetic simulation. Check them again on every replica after the
  feed receipt. Also test the public page, old ETag, thumbnail, oEmbed, code, runs and secret links. A separate
  profile hold must keep the simulation hidden after an item release.
- Exercise a restricted class, revoked link and blocked comment author. A member can moderate their own workspace
  under its ordinary rules. The operator receives no executable run, secret link or private output. Use isolated
  evidence review if required. Never run a simulation on the operator origin.
- Keep profile decisions on their identity feed. Verify replays and restoration from backup with both feeds.
  After the first new write, freeze and reconcile any new decisions before recovery.

## Google Analytics

Google Analytics 4 (GA4) is **off by default**. To count the actions below, use your own web stream and
[configure the API and website consent flow](shared-settings.md#google-analytics). The API counts successful actions by
signed-in visitors who opted in. The first eligible action also sends `activation`.

The editor reports a completed run without sending its code, inputs or recordings to Google.

| Event | When Chaox counts it |
| --- | --- |
| `simulation_created` | Someone creates a simulation |
| `execution_completed` | The editor sees a run it started or saved complete with a recording |
| `simulation_published` | Someone publishes a checkpoint or creates a version |

## Monitoring

- `/health/live` says that the process runs, `/health/ready` that it reaches the database.
- Alert on runs that stay queued, on usage the log says needs reconciling by hand, and on a cloudrunner that isn't
  ready.
- To cap costs, lower `cloudrunner.jobs.limits`, which the web app and the API follow, and the plans' limits in
  Accounts. To stop them, turn off
  `cloudrunner.enabled` or set `config.ai.provider: none`.

## Backups and upgrades

Back up PostgreSQL and the bucket from the same time. The database lists each version's files and each run's
recording, and the bucket holds their bytes. Try a restore on a separate installation.

Read the [release notes](https://github.com/jagveerllc/chaox/blob/main/CHANGELOG.md) and back up before an upgrade.
Images and chart have the same version. Migrations only go forward, so `helm rollback` doesn't undo them. Upgrade one
minor release at a time, or set `backend.strategy.type=Recreate` to skip some, because the old and the new API share
the database for a moment.
