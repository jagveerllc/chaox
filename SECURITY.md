# Security policy

## Reporting a vulnerability

Please **do not** report security vulnerabilities through public issues, discussions or pull requests.

Report them privately through GitHub:
[Report a vulnerability](https://github.com/jagveerllc/chaox/security/advisories/new)
(the repository's **Security** tab → **Advisories** → **Report a vulnerability**).

Please include:

- the affected version (shown by `GET /api/config`) and how Chaox is deployed (compose, Helm, executor),
- a description of the issue and its impact,
- steps to reproduce or a proof of concept,
- any suggested fix.

You can expect an acknowledgement within a few days and an assessment within two weeks. We'll keep you
updated, coordinate a fix and a release, and credit you in the advisory unless you prefer otherwise. Please
give us a reasonable time to release a fix before disclosing the issue publicly.

## Supported versions

Security fixes are made in the latest release. Older versions aren't patched; upgrade to the latest
release to get fixes.

## Scope and hardening notes

In scope: the API, the web app and the player page, the cloudrunner and its run worker, the `chaox` package,
the runtime image and the other container images, the Helm chart and the compose files in this repository.

Chaox runs **user-supplied Python**: in the browser, inside the sandboxed player page, and on the server, in
the runtime image. Deployment choices that matter:

- **The player page.** Simulations in the browser run in Pyodide inside `/player/`, an iframe with
  `sandbox="allow-scripts"` and a sandboxing Content-Security-Policy: an opaque origin with no cookies,
  tokens or app storage, which may only load its own files. Code in it reaching the app's origin, a user's
  session or the network beyond the player's runtime files is in scope.
- **Executors.** The process executor (docker compose, `cloudrunner-standalone`) runs checks and runs inside
  the cloudrunner container. It is not a sandbox; use it only with trusted users. Multi-user installs must use
  the Kubernetes executor (the Helm chart), with a sandboxed runtime class (gVisor) and a separate run
  namespace. Run pods get no credentials and, through the chart's default-deny NetworkPolicy, may reach only
  the cloudrunner's worker port with a one-time token for their own run. Escapes from that isolation (a run
  pod reaching the API, object storage, the database, cloud metadata, another run or the cluster, or using its
  token for anything but its own run) are in scope. See
  [docs/self-hosting.md](docs/self-hosting.md#executors-and-sandboxing).
- The callback secret (`CallbackAuth:SharedSecret`, `CALLBACK_SECRET`) lets its holder start checks and runs
  and report their results. Keep it out of values files and images; the chart generates one if you don't set
  it. It never reaches run pods.
- Keep secrets (database password, S3 keys, the callback secret and AI keys) in a Secret or `.env` file,
  never in values files or images.
- The Helm chart runs every container as non-root with a read-only root filesystem where the image allows,
  drops all capabilities, and mounts a ServiceAccount token only in the cloudrunner, whose Role is limited to
  Jobs and pods in its run namespace.
