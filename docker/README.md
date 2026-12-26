# Chaox images

Every image builds from the repository root (the build context must include `backend/`, `spa/chaox/`,
`runtime/`, `cloudrunner/`, `shared/go/`, `docker/nginx/` and `docker/runtime/`; `.dockerignore` keeps everything
else out). Cloud Build publishes `linux/amd64` release images under `<registry>/images/chaox-<image>:X.Y.Z`.
[Self-hosting](../docs/self-hosting.md#images) covers building from source and
installing a release with registry access.

| Image | Dockerfile (target) | Purpose |
|---|---|---|
| `backend` | `backend.Dockerfile` | .NET API |
| `frontend` | `frontend.Dockerfile` | Angular SPA on unprivileged nginx, with the templates in `nginx/`, and the player page (`sandbox/`, with Pyodide and the wheels) at `/player/` |
| `cloudrunner` | `cloudrunner.Dockerfile` | Cloudrunner service, distroless. `EXECUTOR=kubernetes`: one Job per check or run, from `runtime` |
| `runtime` | `runtime.Dockerfile` (`runtime`) | Every check and run: `python:3.14-slim` pinned by digest, the supported packages at exactly `runtime/packages.json`'s versions (hash-checked wheels, `docker/runtime/requirements.txt`), `chaox` and the run worker in `/opt/chaox`; entrypoint the worker, uid 65532 |
| `cloudrunner-standalone` | `runtime.Dockerfile` (`cloudrunner-standalone`) | `runtime` plus the cloudrunner service; `EXECUTOR=process` (docker compose; not a sandbox) |
| `objstore` | `objstore.Dockerfile` | The storage helper alone, distroless: Compose uses `objstore mb s3://chaox` after MinIO is healthy. The chart adds `--retry-for 10m` while MinIO starts |

```bash
docker build -f docker/backend.Dockerfile -t chaox-backend .
docker build --secret id=npmrc,src="$HOME/.npmrc" -f docker/frontend.Dockerfile -t chaox-frontend .
docker build -f docker/cloudrunner.Dockerfile -t chaox-cloudrunner .
docker build -f docker/runtime.Dockerfile --target runtime -t chaox-runtime .
docker build -f docker/runtime.Dockerfile --target cloudrunner-standalone -t chaox-cloudrunner-standalone .
docker build -f docker/objstore.Dockerfile -t chaox-objstore .
```

[cloudbuild/images.txt](../cloudbuild/images.txt) lists the six for CI and releases, and `docker compose build` builds the
four that compose runs. The backend and frontend need the [shared packages](../CONTRIBUTING.md) first; for Compose, set
`NPMRC="$HOME/.npmrc"`.

## Base images

Every base image is pinned by tag and digest (`golang:1.27-alpine@sha256:...`), so a build is repeatable. The digests
come from one table in the shared packages' repository and are changed there. The runtime's Python is the `PYTHON_IMAGE`
argument, which `lock.py --check` reads (its X.Y must be `packages.json`'s). CI runs `govulncheck` with the same Go, so an
advisory fixed in a newer Go release shows up there.

## The runtime image's packages

`runtime/packages.json` (C7) is the source of truth, shared with the browser runtime. `docker/runtime/lock.py`
turns it into `docker/runtime/requirements.txt` (the supported packages at exactly those versions and their
dependencies, every file's hash) and `build-requirements.txt` (the build backend for `chaox` and the worker).
The supported packages' dependencies are pinned to the browser runtime's versions (`docker/runtime/transitive.txt`,
from Pyodide's lock), so on Linux the image installs exactly the browser's ten distributions: the six supported
packages plus `python-dateutil`, `six`, `tqdm` and `pytz`. What still differs is the Python patch release
(`python:3.14-slim` follows CPython 3.14's latest; Pyodide 314.0.8 is 3.14.2) and the platform builds of the
compiled packages. After changing `packages.json` (or the browser's lock), run `python3 docker/runtime/lock.py`
(it needs `uv`) and commit the files. CI
runs `lock.py --check` (the pins equal `packages.json`; every package both sides install has the browser's
version, read from `sandbox/runtime-lock.json` when it exists, else `transitive.txt`; the Dockerfile's Python is
packages.json's) and, on the built image, `docker/runtime/check_image.py` (the installed distributions are
exactly the lock's Linux pins, everything imports, not root).

## Versions and labels

Every Dockerfile accepts `--build-arg VERSION=x.y.z` (default `0.0.0-dev`) and `REVISION=<git sha>`. `VERSION`
sets `org.opencontainers.image.version` and the version each service reports: the backend's
`InformationalVersion` (`/api/config` `app.version`), `VERSION` for the cloudrunner's `/health`, and `objstore
version`. The `chaox` package in the runtime image carries the version in `runtime/src/chaox/_version.py`
(stamped by `scripts/set-version.sh` at release). Every image carries the `org.opencontainers.image.*` labels (`source`, `licenses`,
`version`, `revision`) that identify the source repository and revision.

The version arguments are declared after the dependency layers, so a new version reuses the cached .NET restore,
npm install, Go module download and the runtime's package install.

## Runtime notes

- Every service listens on 8080 (the cloudrunner also on 8081 for run workers). Run from source, the services
  default to the local development ports: API 5080, cloudrunner 8083.
- Everything runs as non-root: uid 1654 (backend, the base image's `app`), 101 (frontend, nginx), 65532 (Go
  services and the runtime image). Run pods run as 65532 with a read-only root filesystem.
- When building from source, the .NET, Node and Go stages build on the build host's platform and cross-compile. The runtime
  image installs wheels only (no compilers), so its arm64 build needs no native toolchain.
- No shell is needed at run time: the runtime image's entrypoint, the Job command and the cloudrunner's are exec
  form. (`python:3.14-slim` still contains `sh` and `bash`; nothing Chaox runs uses them.)
- The process executor in `cloudrunner-standalone` is not a sandbox: simulations run inside the service
  container. See [docs/self-hosting.md](../docs/self-hosting.md#executors-and-sandboxing).

## Frontend (nginx)

`nginx/templates/default.conf.template` is rendered by the nginx image entrypoint at start. Only these variables
are substituted:

| Variable | |
|---|---|
| `API_UPSTREAM` | Backend base URL. When set (compose), nginx proxies `/api/` and `/health/` to it with buffering off (server-sent events). Empty (Kubernetes with an Ingress or HTTPRoute) disables the proxy |
| `CSP_CONNECT_SRC`, `CSP_FRAME_SRC`, `CSP_SCRIPT_SRC` | Extra Content-Security-Policy sources, space separated, such as the origin of Accounts' sign-in |

The base policy is `default-src 'self'; script-src 'self'; connect-src 'self' https://raw.githubusercontent.com` with
local fonts and the image sources the SPA uses. The one other host is where files of public GitHub repositories are, for
simulations that someone opens from there. The policy is sent on every response, JavaScript included. The app runs no WebAssembly and starts
no workers; the player page at `/player/` has its own policy.

Request header lines may be up to 32 KB (`large_client_header_buffers 4 32k`): access tokens that carry the
`workspaces` claim reach about 13 KB ([Proxies and rolling updates](../docs/self-hosting.md#proxies-and-rolling-updates)).

The player page (`/player/`, built from [`sandbox/`](../sandbox/README.md)) runs user simulations in Pyodide, so
it gets its own headers (`snippets/player-headers.conf`): a sandboxing Content-Security-Policy that names the
host the browser used (`Host`) with `/player/` paths, `nosniff` and
`Access-Control-Allow-Origin: *` for its opaque origin. A reverse proxy in front must pass the original
`Host` header including its port, and Chaox must be opened at a host name or IPv4 address; otherwise
the page can't load its scripts and shows an error. Because nginx decodes `%2F` and `..` before it routes, it
refuses encoded slashes, backslashes and dots under `/player/`, and proxies `/api/` and `/health/` only for
requests sent for those paths. Its
versioned and hashed files are cached as immutable and served from `.gz` siblings (`gzip_static`), or from `.br` ones
for scripts and WebAssembly when the browser accepts Brotli (picked by name, as the image's nginx has no Brotli
module: `snippets/player-brotli.conf`). Building
the image downloads the pinned Pyodide release and wheels once (checked against `sandbox/runtime-lock.json`);
the image needs no network at run time.
