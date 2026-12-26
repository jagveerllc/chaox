# Shared Go code

One Go module, `github.com/chaox/shared`, used by the cloudrunner and the `objstore` image.
The cloudrunner references it with a `replace github.com/chaox/shared => ../shared/go` directive, so Docker
builds copy `shared/go` next to it.

| Package | Purpose |
|---|---|
| `objstore` | Object storage behind one interface. URIs pick the provider: `gs://bucket/key` (Google's official Cloud Storage JSON API client, Application Default Credentials) or `s3://bucket/key` (minio-go; AWS S3, MinIO and other S3-compatible stores). Providers are opened lazily, so an S3-only deployment never needs Google credentials. |
| `executor` | Runs a command, without a shell, either as a Kubernetes Job (`EXECUTOR=kubernetes`) or as a subprocess of the service (`EXECUTOR=process`). Both report the same states (`Pending`, `Running`, `Succeeded`, `Failed`). |
| `callback` | Posts signed completion callbacks (the `requestauth` signature over method, path, timestamp and body, signed afresh per attempt) with retries; `ResolveURL` keeps callback URLs on the backend's origin. |
| `requestauth` | Checks the backend's request signatures (`X-Chaox-Timestamp`, `X-Chaox-Signature`: HMAC-SHA256 over method, target, timestamp and body, one-minute window); see [request authentication](../../docs/CONTRACTS.md#request-authentication). |
| `cmd/objstore` | The `objstore` image: Compose uses `objstore mb s3://BUCKET` after MinIO is healthy. The chart uses `objstore mb --retry-for 10m s3://BUCKET` to wait for MinIO. |

## Storage configuration

| Variable | Default | Meaning |
|---|---|---|
| `STORAGE_PROVIDER` | `gcs` | `gcs` or `s3`. Selects the scheme of URIs the service creates. The cloudrunner only accepts its own in requests. |
| `STORAGE_BUCKET` | | Default bucket when a request does not name one |
| `S3_ENDPOINT` | AWS | For example `http://minio:9000`. No path. `http://` disables TLS |
| `S3_REGION` | `us-east-1` | |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | | Static credentials. When unset, the AWS chain is used (`AWS_*` variables, shared credentials file, IRSA, instance role) |
| `S3_FORCE_PATH_STYLE` | `true` | Path-style addressing, needed by MinIO and most S3-compatible stores |

GCS always uses Application Default Credentials (Workload Identity on GKE, `GOOGLE_APPLICATION_CREDENTIALS`
elsewhere). `STORAGE_EMULATOR_HOST` points it at an emulator such as fake-gcs-server.

SDK choices, made to keep the static helper small and its dependency tree easy to audit:

- GCS: `google.golang.org/api/storage/v1`, Google's official JSON API client. The higher-level
  `cloud.google.com/go/storage` links gRPC and OpenTelemetry and made the helper 37 MB instead of
  19 MB, with nothing gained for single-object transfers. Uploads are resumable (16 MiB chunks) and
  retried by the client.
- S3: minio-go rather than the AWS SDK. It is one small module designed for S3-compatible endpoints
  (path-style addressing, custom endpoints, streaming multipart uploads) and still supports the
  AWS credential chain. S3 support adds about 9 MB.

## Executors

A task is a command, started without a shell, so its image needs none. Both modes give it the same environment:

| Variable | Kubernetes | Process |
|---|---|---|
| `WORKSPACE`, `HOME` | `/workspace` (emptyDir) | fresh temporary directory, removed when the task ends |
| `TMPDIR` | unset (`/tmp` in the container) | `$WORKSPACE/.tmp` |
| `RESULT_FILE` | `/dev/termination-log` | `$WORKSPACE/.result` |

A task reports a failure reason by writing one line to `RESULT_FILE`. When it does not, both executors fall back to
the last 80 lines (at most 2 KiB) of output, as Kubernetes' `FallbackToLogsOnError` does.

The process executor runs at most `MaxConcurrent` tasks, queues up to `MaxQueued` more, kills the
whole process group on timeout or cancel (SIGTERM, then SIGKILL after a grace period), keeps
finished status for `Retention`, and passes on only the variables in `PassEnv` (the cloudrunner's are
`PATH`, `LANG`, `LC_ALL` and `TZ`), never `CALLBACK_SECRET` or storage keys. It is not a sandbox: user code
runs as the service's user inside the service container. Use the Kubernetes executor when users are
untrusted.

Every Job pod runs as a non-root user with no service-account token, no service links, all capabilities
dropped, no privilege escalation and seccomp `RuntimeDefault`. `KubernetesConfig` adds what untrusted code
needs: `RuntimeClassName` (for example gVisor), `ReadOnlyRootFilesystem`, `TmpSizeLimit` (a memory-backed
`/tmp`) and `WorkspaceSizeLimit` (the `/workspace` emptyDir; a pod that writes more is evicted, reported
as `Evicted`).

## Tests

```bash
cd shared/go
go test -race ./...
# Optional integration tests against real stores:
OBJSTORE_IT_S3_URI=s3://chaox/it S3_ENDPOINT=http://localhost:9000 \
  S3_ACCESS_KEY_ID=... S3_SECRET_ACCESS_KEY=... go test ./objstore -run Integration
OBJSTORE_IT_GCS_URI=gs://chaox/it STORAGE_EMULATOR_HOST=localhost:4443 go test ./objstore -run Integration
```
