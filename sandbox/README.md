# Chaox player page (`sandbox/`)

The page that shows Chaox runs and, in live mode, runs simulations in the browser: the player
([`@chaox/player`](../player/)) plus a Pyodide worker that runs the [`chaox`](../runtime/) package. Every place
that shows a run embeds it: the web app's editor and viewer, share pages and embeds. Its contract is C9 in the
Chaox contracts. The inline player in agent hosts, an MCP App, is built from here too ([MCP App](#mcp-app)), and
`chaox view` replays runs on a laptop with that same page.

Simulations are real Python, and real Python in Pyodide can reach the page (`import js`, then `fetch`, storage
and so on). So user code only ever runs here, in a sandboxed iframe with an opaque origin, and talks to its
host only through `postMessage`.

Licensed under the [Apache License 2.0](LICENSE).

## Layout

```text
index.html                 the page (no inline script); %PAGE_JS% and %PAGE_CSS% are filled in by the build
src/page.ts                host protocol, the Player, the workers
src/worker.ts              the Pyodide worker: loads the runtime and packages, steps a chaox.Session
src/bridge.py              Python glue in the worker: the session, its frames and errors, export
src/protocol.ts            host <-> page messages (C9) and their validation
src/worker-protocol.ts     page <-> worker messages
src/mcp-app.ts             the inline player for agent hosts (MCP App, C14)
scripts/vendor-runtime.mjs downloads and verifies Pyodide and the wheels into vendor/ (gitignored)
scripts/build.mjs          builds dist/ (esbuild), with a chaox wheel built from runtime/src/chaox
scripts/compile-python.mjs the runtime's bytecode, made at build time by the vendored Pyodide (compile_python.py)
scripts/build-mcp-app.mjs  builds dist/mcp-app.js, and chaox mcp's page (--sync, --check)
runtime-lock.json          every vendored file and its sha256 (committed)
licenses/pyodide-LICENSE   Pyodide's license (MPL-2.0), which the build serves next to Pyodide
licenses/python-LICENSE    CPython's license (PSF), served next to Pyodide as PYTHON-LICENSE
test/                      Playwright tests, the test server and host page, measure.mjs
```

`dist/` (what nginx serves at `/player/`):

```text
index.html, LICENSE
page-<hash>.js, page-style-<hash>.css   the page bundle (the Player is bundled into it)
worker-<hash>.js                        the worker bundle
runtime/pyodide-lock.json               the packages the page may load: the vendored ones and chaox
runtime/pyodide-<version>/              pyodide.mjs, pyodide.asm.mjs, pyodide.asm.wasm, LICENSE (Pyodide's),
                                        python_stdlib-<hash>.zip (the standard library, with bytecode)
runtime/packages/<hash>/                the wheels, with bytecode
runtime/chaox/<hash>/                   chaox-<version>-py3-none-any.whl (without chaox/mcp, the MCP server)
mcp-app.js                              the MCP App, for hosted servers' ui://chaox/player page
*.gz                                    gzip siblings of compressible files, for nginx's gzip_static
*.br                                    Brotli siblings of immutable scripts and WebAssembly, served by name
```

## Build and test

```bash
cd player && npm ci && npm run build && cd ..   # the page bundles @chaox/player (a file: dependency)
cd sandbox
npm ci
npm run vendor          # Pyodide and the wheels into vendor/ (network, build time only); verifies every sha256
npm run build           # dist/; the first build also compiles the runtime's bytecode (a minute or two), later
                        # ones reuse it from vendor/compiled/
npm run lint && npm run typecheck
npx playwright install --only-shell chromium     # once
npm test                # Playwright, headless Chromium; starts test/server.mjs on 127.0.0.1:17715-17716
                        # (test/view.spec.ts runs chaox view with uv on 17713, and is skipped without uv)
npm run measure         # load times and step rates (see Measurements); SANDBOX_DIST=<dir> measures another build
```

`npm test` runs against the test server, which serves `dist/` with the same headers as nginx
(`test/headers.mjs`; `test/nginx.spec.ts` checks the nginx template against it). To run the suite against
the frontend image itself, start it and point the test server's `/player/` at it:

```bash
docker build --secret id=npmrc,src="$HOME/.npmrc" -f ../docker/frontend.Dockerfile -t chaox-frontend:dev ..
docker run -d --rm --name chaox-player-test -p 127.0.0.1:17719:8080 \
  -e API_UPSTREAM=http://host.docker.internal:17715 chaox-frontend:dev
SANDBOX_PLAYER_UPSTREAM=http://127.0.0.1:17719 npx playwright test
```

`API_UPSTREAM` sends nginx's own `/api/` proxy back to the test server, which records every request, so the
encoded-path tests see whatever nginx would let through to the API. In proxy mode the test server sends
`/player/` paths to nginx, and `/__nginx/<path>` sends any raw path (outside `/player/` too).

## Host protocol

Messages are `{chaox: 1, type, ...}`. The page posts to `parent` (target `*`) and accepts messages only from
`parent`; anything that isn't a well-formed message is ignored. The host must check
`event.source === iframe.contentWindow`, and treat everything the page sends as untrusted data: it comes from
user code (show text as text, size-check recordings before storing them).

| Direction | type | Fields |
|---|---|---|
| page → host | `ready` | `version` (chaox), `runtime: {chaox, pyodide, python}` |
| page → host | `runtime` | live mode: `ready: true`, `versions: {chaox, pyodide, python}` once Pyodide, chaox and numpy are loaded (after `init`, before any `load`; a bare `init` also gets `status: ready`); or `ready: false`, `error` |
| host → page | `init` | `mode: "live" \| "replay"`, `theme?: "dark" \| "light"` |
| host → page | `theme` | `theme: "dark" \| "light"`: the host's theme changed; the run goes on |
| host → page | `layout` | `fill`: `true` when the iframe has a height of its own, which the player then fills, with the picture in the main column and everything else beside it; `false` (the default) when the host gives the iframe the page's `resize` height |
| host → page | `load` | `source`, `params?`, `keep?` (values of an earlier run, used where `source` still declares the parameter and allows the value), `seed?`, `settings?: {steps?, dt?}`, `autoplay?`, `filename?`, `id?` (a positive whole number, or text of 1 to 64 characters), `files?: {name: ArrayBuffer}` (the simulation's data files, transferred; see Data files below) |
| host → page | `recording` | `runJson`, and `files: {path: ArrayBuffer}` or `lazy: true`; `params?` (the ParamJSON schema, to list the run's values; a replay's values are read-only) |
| page → host | `file-request` | `id`, `path` (lazy replay; only C4 paths) |
| host → page | `file` | `id`, `path`, and `data: ArrayBuffer` or `error` |
| host → page | `control` | `action: play \| pause \| step \| reset \| stop`, `params?`; or `action: "speed"`, `value` |
| host → page | `export` | the current run as a recording |
| page → host | `info` | `params`, `settings`, `seed`, `channels`, `values`, `changes?`, `loadId?` |
| page → host | `changed` | live mode: `step`, `params` (new values of live parameters from that step on), `loadId?` |
| page → host | `status` | `status`, `step`, `t`, `error?`, `stuck?`, `loadId?` |
| page → host | `log` | `step`, `t`, `level`, `message`, `loadId?` |
| page → host | `recording` | `files: {path: ArrayBuffer}` (C4), or `error` (phase `export` when the export itself failed, `limit` past the caps, or the C1 phase of a failing `summary()`); `loadId?` |
| page → host | `resize` | `height` (the page's height in CSS pixels, when it changes) |
| page → host | `key` | `key: "Escape"`: pressed in the page and not used by it (not with a modifier, not while a select's list is open), so the host can close a dialog the player is in |

`loadId` is the `id` of the `load` a message belongs to, as the host sent it (the page doesn't compare or interpret
it), when the host gave one, so a host can drop what an older load still sends (a preloaded simulation's `setup()`
finishing after the person pressed Run with edited code). A reset is the same load again. Every `info`, `changed`,
`status`, `log` and `recording` of a load carries it: the statuses while it loads, runs, fails or its worker crashes, its
logs, and export replies, including the error reply to an export left pending when its worker was replaced.
Messages not tied to a load have none: `ready`, `runtime`, the statuses of a bare `init` (`loading-runtime`, then
`ready` once Python is loaded), `resize`, `key`, `file-request`, and everything in replay mode. The page never
relays messages from a worker it replaced.

In live mode the player's bar leaves out how the run is going: the host shows it, from the `status` messages.

Additions to C9: `ready.runtime`, the `runtime` message, the `layout` and `theme` messages, `load.id` and `loadId`, the `key` message, `info.values`
(the parameter values this run started with), `info.changes` and the `changed` message (what changed while it went on, so far
and one at a time), `control` `speed` (a multiple of 30 steps per second; 0 runs as fast as the page
takes frames) and `stop`, `status.stuck`, `load.keep`, `recording.params`, `filename` in `load`, and `error` in the `recording` reply. C16 adds `load.files`
and `data_file` in errors.

**Live mode.**
- `init` with `mode: "live"` starts loading Pyodide at once (status `loading-runtime`), while the host prepares
  the source; a `runtime` message (and, if nothing was loaded yet, `status: ready` without a `loadId`) says
  when Pyodide, chaox and numpy are ready, so a host can show that before anything is loaded. `load` before
  `init` starts live mode too.
- After `load`: `info` (the channel index after setup), the setup frame, then status `ready` (or `running`
  with `autoplay`). Statuses: `loading-runtime`, `ready`, `running`, `paused`, `completed`, `failed`. While a
  run plays the host gets a `status` with the step about every 250 ms. A later `info` follows when new
  channels appear.
- A run completes at `settings.steps` (default: the simulation's `cx.settings`; `steps: null` runs until
  stopped) or when `done(sim)` is true. A completed or failed run stays so until `reset` or `load`.
- `reset` starts the same run again: same source, same seed, and the given `params` merged into the current
  ones. It keeps playing if the run was playing. The params form in the player resets the same way, except for a parameter
  with `live: true` once the run has taken a step: the next step gets the new value, and the host a `changed`. A reset
  starts with no changes.
- `stuck: true` in a `status` says the simulation's code has been running for four seconds without returning
  (a slow step, or a loop that never ends); a status without it follows once it returns. `stop` ends the run
  there: `status: failed` with an error that says where, the frames so far stay in the player, and there is
  nothing left to export.
- Errors (the C1 error JSON) arrive in `status: failed` and show in the player; what the failing call logged
  arrives as `log`s first.
- `export` replies with a `recording`: the run so far as C4 files. See [Export](#export).

**Data files.** `load.files` holds the simulation's data files (C16), which its code reads with `cx.data(name)`;
the host fetches them with its own credentials and transfers them.
- The page checks them first: names as the runtime has them (`^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`, not ending in
  `.`), ArrayBuffers only, at most 100 MB in all. Anything else fails the load (`status: failed`, phase `load`,
  a message that says what is wrong, with the load's `loadId`) before any worker sees it, and stops the run it
  replaces.
- The page keeps the files and gives every worker a copy, so a `reset` runs with the same files. A `load` without
  `files` has none.
- The worker writes them into a fresh `/home/pyodide/data/`, read-only (the files 0444, the directory 0555), and
  passes that directory to the session as `data_dir`. An export's `run.json` lists them in `data` (name, size,
  sha256); the files aren't in the recording.
- A missing file is the simulation's error: `FileNotFoundError` naming the files it has, with `data_file` in the
  error JSON.

**Linked playback.** The host may send `init` with `sceneOnly: true` in replay mode to put the
controls in the host. After sending a recording it may send `control` with `action: "seek"`,
`step` (a nonnegative safe integer) and `id` (an increasing positive safe integer). This pauses
replay. Only the latest pending seek for that recording is acknowledged. The page answers
`seeked` with the same `id` and the **recorded** `step` and `t` (null when unavailable).
These can precede the requested step for a sampled recording. A host must use the returned
position and never infer an exact frame from the requested step.

**Replay mode.** `recording` hands the run to the Player; the host's `control` messages drive its playback
(`reset` seeks to the start). Status follows the playback: `ready` once loaded, `running` while it plays,
`paused`, and at the last frame `completed`, or `failed` with the run's error for a recording of a failed run.
A recording that can't be read is `failed` too. A chunk that fails to load, or a panel that fails to draw, is reported
as an `error` log, and the replay goes on where it can. The
first frame shows as soon as it's loaded, before Play; a channel the simulation first emits in `step()` (not in
`setup()`) has nothing to show at step 0. With `lazy: true` the page asks for each file as the Player needs it
(`file-request`, answered by `file`; two minutes per file), so a long recording isn't shipped at once. The
page only asks for C4 paths (`run.json`, `sim.py`, `metrics.csv`, `logs.jsonl`, `frames/NNNNNN.cxf.gz`). No
worker or Pyodide is loaded for a replay. `export` in replay returns the files it was given (an error for a
lazy replay: the host has them).

## MCP App

The inline player that agent hosts (Claude, VS Code and other MCP Apps clients) show for `run_simulation` and
`get_run` results: `src/mcp-app.ts`, contract C14, the tools' contract C12 (`shared/mcp/`). It speaks the MCP Apps
host protocol (spec 2026-01-26) directly: JSON-RPC over `postMessage` with the host, which frames it in its own
sandboxed iframe (the `@modelcontextprotocol/ext-apps` SDK would bring zod and the MCP SDK along). It runs no
Python and loads no worker: it replays recordings with `@chaox/player`.

- `ui/initialize` (declaring the `inline` display mode), then `ui/notifications/initialized`; the host's theme
  and style variables apply, and `ui/notifications/size-changed` reports the page's height as it changes.
- A tool result's `structuredContent` is a RunResult. Its `recording` holds signed links (fetched as the player
  needs each file, without credentials; on 401 or 403 it gets fresh links from `get_run`, at most twice per file,
  and files that expire together share one renewal) or the files as base64. Without one it shows status, summary, error and each metric's points; a run still going is followed
  with `get_run` (`wait_seconds` 20, for up to 30 minutes).
- The params form (the RunResult's `params_schema`, else inferred from the values) calls `run_simulation`
  through the host (`tools/call`) with the call's `code`, `simulation_id`, `version`, `dt`, `kind` and
  `workspace`, and the run's seed and steps. When the call carried no code (a `get_run` result, a saved
  simulation), the code is the recording's `sim.py`, exactly what ran. The params are the run's values with the
  form's on top, so values the form doesn't show keep theirs. Then `ui/update-model-context` tells the agent what
  ran (hosts may ignore it).
- Everything in a result is untrusted: text is shown as text, and only `http(s)` URLs are fetched or opened
  (`ui/open-link`). Only messages from the frame's parent count.

Two builds of it (`npm run build:mcp-app`, which needs `player/` built but not the vendored runtime):

- **`dist/mcp-app.js`** (also part of `npm run build`, which adds its `.gz` sibling; the standalone build removes a
  stale one), which the frontend image serves at `/player/mcp-app.js`.
  A hosted server's `ui://chaox/player` page loads it from `<PublicUrl>/player/mcp-app.js` and declares that
  origin in its `_meta.ui.csp` (`resourceDomains` for the script, `connectDomains` for the signed links). It is
  served like everything under `/player/`: `Content-Type: text/javascript`, `X-Content-Type-Options: nosniff`,
  `Access-Control-Allow-Origin: *` (so a module script or a `crossorigin` load from the host's sandbox origin
  works; the file is public and fetched without credentials) and, its name being fixed, `Cache-Control: no-cache`
  (revalidated with its ETag), with a `.gz` sibling. The page's CSP header has no effect on a script. The script
  waits for the body, so the page can load it from its head.
- **`runtime/src/chaox/mcp/player.html`**, one page with the script inlined, which `chaox mcp` serves. It loads
  nothing, so its `csp` declares no domains. `npm run build:mcp-app -- --sync` writes it; `-- --check` (CI) fails
  when it differs from what the source builds.

`test/mcp-app.spec.ts` drives both from a stand-in host (`test/host/mcp-host.js`): the packaged page under the MCP
Apps default CSP, the hosted page loading `/player/mcp-app.js`, signed links (`/mcp-files/`, a recording in
`test/fixtures/mcp-run/` made by `chaox run`), reruns through `tools/call`, following a run, errors shown as
text, and a sibling frame that tries to drive it.

**`chaox view`** (`runtime/src/chaox/_view.py`) serves the packaged page too, as a page of its own (not framed),
with a `<meta name="chaox-view">` tag whose JSON names the run (`run`), its directory (`dir`) and the list it came
from (`list`, a path on the same server, or null). The page then speaks no MCP: it reads `run.json` next to its
own URL, shows the run's header, summary and player, and fetches every other file relative to its URL as the
player needs it (`credentials: "omit"`). Its params form can't run anything, so it shows the `chaox run` command
for the new values. `chaox view` serves it under a sandboxing CSP (an opaque origin, the inline script by hash,
`connect-src 'self'`); `test/view.spec.ts` drives a real `chaox view` with real recordings.

## Live runs

- **One run per worker.** `random`, `np.random`, imported modules and whatever a simulation changes
  (`np.seterr`, warning filters, monkeypatches) are process-wide, so every run gets a worker where no user code
  has run. A worker refuses a second run; the page terminates a used worker and starts the next run on a
  spare. Once user code starts, the page starts the spare: a worker that loads Pyodide and the packages the
  current source imports, so a reset or the next load starts at once. The worker reports before it runs any
  user code, so a top level, `setup()` or `step()` that never returns is stopped by the next reset or load.
- **Packages** load from the source's imports (`pyodide.loadPackagesFromImports`), from the lock the build
  writes: numpy, scipy, pandas, networkx, simpy and mesa with their dependencies, and chaox. Anything else
  fails with `ModuleNotFoundError`; there's no pip at run time. They and the standard library come with their
  bytecode ([Bytecode](#bytecode)).
- **The spare installs, it doesn't import.** It loads the packages the source imports but imports none of
  them: chaox puts the warning filters back to how they were at `import chaox` for every load, so a module
  imported ahead of the run (scipy.special sets one at import) would behave differently from one the run
  imports itself. With the bytecode, importing is the cheap part.
- **Frames.** The worker sends `frame.encode()` (C3: a JSON header and transferable buffers); the page decodes
  them with the Player's `decodeFrame` and pushes them. At most 4 frames are in flight, so a fast simulation
  waits for the page instead of queueing frames. Speed 1 is 30 steps per second (the player's replay rate);
  speed 0 is as fast as the page takes frames.
- **Determinism.** Python starts with `PYTHONHASHSEED=0`, and chaox seeds `sim.rng`, `random` and `np.random`
  from the run's seed, so a run repeats exactly in the browser. Across hosts chaox promises the same results
  for the same runtime versions (Pyodide is 32-bit, so `hash()` values and set orders can differ from a 64-bit
  server: sort sets).

## Export

A live run feeds a `cx.Recorder`, and `export` writes `Recorder.snapshot()` with chaox's own writer in the worker,
so the files are what `chaox run` writes and the run goes on: every metric value and log entry, spatial frames
every `record_every` steps with the channels emitted in between, thinned to the recorder's frame and byte
budgets (2000 frames, 256 MB of arrays). `run.json` has `"snapshot": true`. A run still going is recorded as a
complete run of the steps so far (`steps` is `steps_completed`); `summary(sim)` runs at export. A failed run
exports with its error, and a file that didn't load exports as a failed recording. An export that breaks in
the worker answers with an error and the run goes on. The page passes on only C4 files (at most 1004, 512 MB).

## Security

The page is served with a sandboxing CSP, so it gets an opaque origin however it is framed: no cookies, no
storage, no access to the host's DOM, no navigation of the host, no popups or forms. Hosts still frame it as
`<iframe sandbox="allow-scripts" src="/player/">`: the CSP covers the player's own documents, the attribute
also covers anything the frame is navigated to.

What the tests prove (`test/security.spec.ts`):

- **From the simulation (the worker).** A worker has no `document`, `parent`, `top` or Web Storage at all.
  What it does have is blocked: `indexedDB` and `caches` (opaque origin); `fetch` with `credentials:
  "include"` (GET and POST) to the app's API, to an encoded path that would decode to it, or to another
  origin; WebSocket and EventSource to the API or another origin; `importScripts` from another origin; and
  code started from `blob:` (a nested worker, or `importScripts` of a blob), which runs under the same policy.
- **From script in the page itself** (as if through a bug in the player): `document.cookie`,
  `parent.document`, `localStorage`, `sessionStorage`, `indexedDB`, `caches`, `top.location`, `window.open`,
  image loads, a nested worker and the same requests all fail.
- None of these requests reaches the API or the other origin (the test servers record every request), and the
  host's cookies (Lax, Strict, HttpOnly and `SameSite=None`), storage and location are untouched. That holds
  for requests the page or the worker *makes*. Page script could still navigate its own frame to `/api/...`
  (a navigation, which no CSP directive covers), which sends `SameSite=None` cookies like any link would; the
  sandbox can't read the response, and the navigation ends the page, so no user code runs on after it. User
  code in the worker can't navigate anything.
- Framed without the `sandbox` attribute, or with permissive flags (`allow-same-origin`,
  `allow-top-navigation`, `allow-popups`), the page is still opaque and blocked: its own CSP sandboxes it.
- **Messages.** Only the parent drives the page (a sibling frame and the page itself are ignored). User code
  can replace the worker's message handler and post anything, so the page checks everything from the worker
  before the host sees it (`src/sanitize.ts`): `info` is shape-checked (ParamJSON, settings, seed, channel
  index, values), a change may only name live parameters (at most 1,000 a run), statuses must be C9's, errors are C1's shape, logs are capped at 10,000 per run plus one
  notice, and an export may only hold C4 files (at most 1004 and 512 MB in all). Volume is bounded too: statuses
  reach the host in bursts of up to 8 and then about 4 a second, the latest kept; an `info` passes only when it
  changed, at most 300 a run.
- **Hangs.** A worker reports that user code is about to run before running any, so a file whose top level, a
  `setup()` or a `step()` that never returns is stopped by the next reset or load (the worker is terminated).

### Content-Security-Policy

For a request to host `H` (the original `Host` header, including any non-default port):

```text
sandbox allow-scripts; default-src 'none'; script-src H/player/ 'wasm-unsafe-eval' blob:; worker-src blob:;
connect-src H/player/runtime/; img-src H/player/ data: blob:; style-src H/player/ 'unsafe-inline';
font-src H/player/
```

It is C9's policy with these changes:

- **Paths instead of `'self'`.** With `'self'`, the sandboxed page and its worker could still send requests
  to the app's own `/api/` with `credentials: "include"`, and the browser attaches the app's `SameSite=None`
  cookies to them (the response stays unreadable, but the request is made). The tests showed it. So the
  server sources are narrowed to `/player/` on this host, and connections to `/player/runtime/` (Pyodide's
  lock, wasm, stdlib and the wheels). The host appears without a scheme, so it matches the page's own.
- **Fails closed.** A host a CSP source can't name (an IPv6 literal, a name with `_`) gets `sandbox;
  default-src 'none'`: nothing loads, and the page's static message asks for a host name. (Falling back to
  `'self'` would reopen the cookie issue.)
- **`worker-src blob:` only.** The page's origin is opaque, so a same-origin worker script URL is refused; the
  worker is a `blob:` URL that `importScripts` the worker bundle.

What Pyodide needs, and nothing more: `'wasm-unsafe-eval'` (it compiles WebAssembly; no `'unsafe-eval'`),
`blob:` for the worker, and module scripts from `/player/` (it imports `pyodide.asm.mjs`). `style-src
'unsafe-inline'` is for the Player's injected stylesheet.

**Encoded paths.** Chromium compares a URL with a CSP path segment by segment, percent-decoding each segment:
`/player/runtime/..%2f..%2fapi/whoami` is a path under `/player/runtime/` with an odd segment `../../api`, so
the CSP allows it. nginx then decodes `%2F` into a separator and resolves `..` before it picks a location, so
the request would land on the API. What keeps it from the API are the guards on nginx's `/api/` and `/health/`
locations: they proxy only requests whose raw path (`$request_uri`) starts with that prefix. nginx also refuses
encoded slashes, backslashes and dots in a `/player/` path (not its query string), which stops such requests
early. Another proxy or ingress in front that decodes paths before routing could still send such a request to
the API: **path restrictions are best-effort**. For a
high-assurance install, serve the player from its own origin (a separate host name), so nothing the app
authenticates is reachable from it at all: `App:PlayerOrigin` and the frontend's `PLAYER_ORIGIN`
([The player page on its own origin](../docs/self-hosting.md#the-player-page-on-its-own-origin)).

Behind a reverse proxy, preserve the original `Host` header and port: the policy names it, and a
page whose scripts are blocked shows an error saying so instead of staying blank.

Other headers: `X-Content-Type-Options: nosniff`, and `Access-Control-Allow-Origin: *` because the page's own
fetches of these public files come from an opaque origin (they carry no credentials). No `X-Frame-Options` or
`frame-ancestors`: share pages, embeds and agent hosts frame the player from other origins.

The app's own policy needs nothing new: it already has `frame-src 'self'`, which the editor needs to frame
`/player/`. A host on another origin needs that origin in its `frame-src`.

## Runtime vendoring

`scripts/vendor-runtime.mjs` reads the versions from `runtime/packages.json` (C7) and writes `vendor/`:
Pyodide's core files and the wheels of numpy, scipy, pandas, networkx (Pyodide's builds) and simpy and mesa
(PyPI), with their dependencies. Normal runs download what `runtime-lock.json` pins and verify every file's
sha256, cached files included; they fail if the lock no longer matches `runtime/packages.json`.

`npm run vendor -- --update` re-resolves the lock:

- Pyodide's wheels are checked against the sha256 in Pyodide's `pyodide-lock.json`; PyPI wheels against
  PyPI's JSON API digests.
- Pyodide's core files have no published digest, so they are compared with the npm package of the same
  version (`node_modules/pyodide`, whose integrity `package-lock.json` pins).
- Dependencies of pure-Python wheels come from their own metadata, as pip would install them on the server.
  Pyodide's lock also lists optional ones (networkx would pull in matplotlib, pillow, fonttools and more).
  Compiled packages keep Pyodide's dependencies. micropip isn't vendored.

The vendored set is 36.8 MB. A simulation loads only what it imports.

Pyodide is MPL-2.0 and its release files carry no license text, so `licenses/pyodide-LICENSE` (pyodide/pyodide's
`LICENSE` at the pinned release, the plain MPL-2.0 text) is committed and the build serves it as
`runtime/pyodide-<version>/LICENSE`. CPython's `LICENSE` at the Python release `runtime-lock.json` pins
(`licenses/python-LICENSE`) is served beside it as `PYTHON-LICENSE`, for the interpreter in `pyodide.asm.wasm` and
the standard library zip; take it from that release again when the Python version moves. The wheels carry their own licenses in their `*.dist-info`. The repository's
`NOTICE` lists these third-party components.

### Bytecode

Pyodide ships the standard library and the wheels as Python source only, so every worker used to compile each
module it imported before running it: well over a hundred standard library modules for Pyodide's own start (about
1.4 s of it here), then numpy's (0.4 s), chaox's and the simulation's packages'. The build adds the bytecode
(`scripts/compile-python.mjs` runs `scripts/compile_python.py` in the vendored Pyodide under Node, so it is the
very interpreter build that loads it):

- **Wheels** (chaox's too): `<package>/__pycache__/<module>.cpython-314.pyc` for every module outside `tests/`,
  where a pip install leaves them, listed in the wheel's RECORD.
- **The standard library**: `<module>.pyc` right after the source in the zip, for the 218 modules a probe at
  build time imports: Pyodide's start, its package installs, the supported packages and their main subpackages,
  common standard library modules, and a chaox run with an export (each probe in a fresh interpreter). Frozen
  modules are built into the interpreter and need none; the other 300 or so modules stay source only and
  compile when something imports them.

Every `.pyc` is hash-based and unchecked (PEP 552): unpacking doesn't keep file times, and the import system uses
it without looking at the source. The sources stay, so tracebacks, `linecache` and `inspect` work as before
(mesa calls `inspect.getmodule` on its callers at import, which needs them). The output is deterministic, so the
files are named by their content (`packages/<hash>/`, `chaox/<hash>/`, `python_stdlib-<hash>.zip`) and cached as
immutable, and the generated `pyodide-lock.json` carries their sha256, which Pyodide checks as it fetches each
wheel. The inputs are the vendored files, verified against `runtime-lock.json` first. Outputs are cached in
`vendor/compiled/` by their inputs (and the compiler's own source), so a build that changes nothing starts no
interpreter; CI caches them too.

The archives stay deflated. Repacking them stored (served gzipped, so the worker doesn't inflate) measured slower
in the browser, since the HTTP cache, the integrity check and the copies into the worker then handle the
uncompressed size, and it would triple `dist/`. What the bytecode costs is transfer: about 4 MB more for a numpy
simulation (13.4 MB instead of 9.4 MB), which shows on a slow link's first visit ([Measurements](#measurements)).

| File | Vendored | Served, with bytecode | Source |
|---|---|---|---|
| pyodide.asm.wasm | 9.6 MB (3.6 MB gzipped) | the same | Pyodide 314.0.8 |
| pyodide.asm.mjs, pyodide.mjs | 1.3 MB (0.27 MB gzipped) | the same | Pyodide |
| python_stdlib.zip | 2.5 MB | 4.9 MB | Pyodide |
| scipy 1.18.0 | 14.0 MB | 19.1 MB | Pyodide |
| pandas 3.0.2 | 4.2 MB | 7.8 MB | Pyodide |
| numpy 2.4.6 | 3.0 MB | 4.5 MB | Pyodide |
| networkx 3.6.1 | 1.1 MB | 2.8 MB | Pyodide |
| pytz, python-dateutil, six (pandas) | 0.75 MB | 0.95 MB | Pyodide |
| tqdm (mesa) | 0.08 MB | 0.19 MB | Pyodide |
| mesa 3.5.4, simpy 4.1.2 | 0.32 MB | 0.81 MB | PyPI |
| chaox | | 0.2 MB | built from `runtime/` |

`dist/` comes to 52 MB with the page (gzip siblings save 7.4 MB of transfer, mostly on the wasm; Brotli siblings of
Pyodide's core and the page's scripts save 0.9 MB more, for every first visit: 2.7 MB instead of 3.6 MB for the wasm).

## Measurements

`npm run measure` drives headless Chromium (Playwright's bundled build) and reports, from creating the iframe,
the median time to: the page's `ready` message; the runtime (Pyodide with chaox and numpy loaded in the worker,
downloaded while the interpreter starts); `packages` (the source's other packages loaded, user code starts; this
build only); the first frame (setup run, the frame shown). "Cold" is a fresh browser profile, "warm" a second load
with the HTTP cache filled. `MEASURE_COMPARE=<dir>` measures another build's load times taking turns with this
one, so both see the same machine load; that is how the numbers below compare the build before the bytecode
(`before`) with this one (`after`).

The machine is the shared development machine, a 2019 Intel i9 MacBook (8 cores, 16 threads), which other
agents' builds, test suites and containers kept loaded throughout (load average 11 to over 100). Absolute
times are upper bounds that varied by a factor of three between runs; the before/after ratios held in every run.

**Localhost, the two builds taking turns** (5 repeats, load average 11 at the start, 24 at the end):

| Simulation | Load | Runtime before | Runtime after | First frame before | First frame after |
|---|---|---|---|---|---|
| numpy only (boids) | cold | 3.93 s | 1.20 s | 3.97 s | **1.26 s** |
| numpy only (boids) | warm | 3.48 s | 1.21 s | 3.52 s | **1.24 s** |
| scipy + networkx | cold | 3.37 s | 1.20 s | 8.35 s | **3.81 s** |
| scipy + networkx | warm | 3.33 s | 1.60 s | 8.27 s | **4.24 s** |

With bytecode, scipy + networkx reach `packages` at 3.1-3.4 s: installing scipy (its 107 shared libraries are
loaded and linked when it installs) is now most of what is left.

**Over 20 Mbit/s with 40 ms latency** (the test server's simulated link), taking turns, 3 repeats at load average
55 to 60, so only the ratios mean much:

| Simulation | Load | First frame before | First frame after |
|---|---|---|---|
| numpy only (boids) | cold | 16.3 s | 9.7 s |
| numpy only (boids) | warm | 11.1 s | 4.6 s |
| scipy + networkx | cold | 37.9 s | 27.1 s |
| scipy + networkx | warm | 27.6 s | 20.7 s |

At a quieter moment (load average about 6), the build before measured on its own: numpy 3.23 s cold and 2.98 s
warm on localhost, 9.08 s cold and 4.25 s warm over 20 Mbit/s; scipy + networkx 8.7 s cold on localhost, 20.3 s
cold over 20 Mbit/s. The page itself is ready in 13-30 ms (55-120 ms over the throttled link), unchanged.

**0.4: Brotli siblings, and wheels fetched early (measured on a 4-core Linux container, 3 repeats, taking turns).**
Brotli siblings of Pyodide's core and the page's scripts send 0.9 MB less on every first visit. Over 20 Mbit/s the
cold first frame went from 6.84 s to 6.50 s with numpy and from 17.8 s to 17.4 s with scipy + networkx; on localhost
the difference is noise. Fetching the wheels a source imports while Pyodide starts (into the HTTP cache, before
`loadPackagesFromImports` can run) was tried and left out: over 20 Mbit/s it made scipy + networkx's cold first
frame 24 s instead of 17 s, because the wheels compete with the runtime for the link and Chromium's cache for a
fresh profile kept no 14 MB scipy wheel, so it was downloaded twice. Doing it well would mean handing the
prefetched bytes to Pyodide's loader and starting only once the core has arrived, for at most a second or two.

| Reset with new params, to the new run's first frame | |
|---|---|
| spare worker warm | 20-25 ms (unchanged) |
| right after the run started (spare still loading) | 1.6 s under heavy load (3.4 s before, at load average ~6) |

| Boids, numpy all pairs, as fast as the page takes frames (load average ~6) | |
|---|---|
| 300 boids | 50 steps/s |
| 1000 boids | 4.9 steps/s |

Step rates don't depend on start-up and this work doesn't change them.

- **Where the time went.** Pyodide's wasm isn't it: V8 compiles it lazily, and instantiating it takes 60-90 ms.
  Compiling Python source was: the standard library modules Pyodide's start imports (about 1.4 s of a 1.9-2.5 s
  start, all in `import _pyodide_core`), then numpy's (0.4 s), chaox's, networkx's (0.8 s) and scipy's. With
  the bytecode, Pyodide starts in about 0.5-0.6 s, `import numpy` takes 0.13 s, `import networkx` 0.18 s and
  `import scipy.spatial` 0.36 s ([Bytecode](#bytecode)).
- **Against the plan's exit criteria.** Warm with numpy under ~1.5 s is met (1.24 s, and a host that sends `init`
  when the editor opens hides most of it). Cold under ~6 s is met on localhost (1.26 s). Over 20 Mbit/s a first
  visit pays for the bytecode's extra 4 MB (about 1.6 s of the link's time) but saves more in CPU on this
  machine; on a fast machine with a slow link the two come out about even.
- **Evaluated and left out**, with what was measured:
  - *Memory snapshots.* Pyodide 314.0.8's are private (`_makeSnapshot`, `_loadSnapshot`), restore linear memory
    and the JavaScript handle table only, not the shared libraries a package loaded (numpy's 13) or the file
    system, and must be made where they are loaded. So no snapshot can hold numpy or chaox. One of a bare
    interpreter started 0.2 s faster than the bytecode alone, in Node, for a 31 MB file (4.9 MB gzipped).
  - *Stored archives,* served gzipped so the worker doesn't inflate: slower in the browser, and three times
    the size on the server ([Bytecode](#bytecode)).
  - *Lazy extension modules* (`dlopen` at import instead of linking all of scipy's 107 libraries at install):
    the install got about 0.8 s faster, but `import scipy.spatial` (42 of them) about as much slower, and it
    means patching a private Pyodide function.
  - *Pre-importing in the spare*: changes what a run sees ([Live runs](#live-runs)).
  - *Sharing compiled wasm between workers*: compiling takes 60-90 ms, so there is little to share.

## Follow-ups

- Cold starts over slow links: the worker could hand the wheels a source imports, fetched while Pyodide starts, to
  Pyodide's loader instead of the HTTP cache, and start them only once the core has arrived (a plain prefetch was
  measured and left out, [Measurements](#measurements)).
- Pyodide's memory snapshots, once they can hold packages with compiled code, and lazy extension modules, once
  Pyodide offers them (its linker re-checks every symbol after each library, which makes scipy slow to install).
