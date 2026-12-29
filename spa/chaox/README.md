# Chaox web app

An Angular 22 app: standalone components, signals, Tailwind 4 and CodeMirror. What it does is in the
[user guides](../../docs/getting-started.md). Sign-in, the header and menus, API keys, settings, dialogs and the design
come from the shared packages (`@jagveerllc/platform`, `@jagveerllc/design`). Change them there.

| Folder | What is in it |
|---|---|
| `src/app/api` | The API's types |
| `src/app/core` | The current workspace, Chaox's settings from `/api/config`, API clients |
| `src/app/player` | The host side of the player page |
| `src/app/features` | A folder per area: `explore`, `simulations` (page, editor, runs), `sweeps`, `versions`, `compare`, `data-files`, `agents`, `embed` |
| `src/app/layouts`, `src/app/shared` | The frame around the pages, and pieces that several areas use |
| `e2e` | Browser tests against a running stack ([test/e2e](../../test/e2e/README.md)) |

Nothing about a deployment is built in. The app asks `GET /api/config` before it starts, and hides what the server or the
workspace's plan doesn't have.

## Run it

It needs the player built first, and an API: the stack of [test/e2e](../../test/e2e/README.md), or the
[API from source](../../CONTRIBUTING.md#running-services-from-source).

```bash
(cd player && npm ci && npm run build)
cd spa/chaox && npm ci
CHAOX_API_URL=http://localhost:8080 npm start      # http://localhost:4200, with the API and player of the Compose stack
```

`CHAOX_API_URL` controls `/api` (default port 5080). `CHAOX_PLAYER_URL` independently controls `/player`
(default port 8080). With the [Accounts development stack](../../CONTRIBUTING.md#development-setup), set
both to `http://localhost:17630`.

## Check it

```bash
npm run lint && npm run typecheck && npm test -- --watch=false && npm run build
```

`e2e/a11y.spec.ts` runs axe (WCAG 2.2 AA) on every page in both themes. Add a new page or dialog to it. What it can't
see: name a control by its visible text, keep one `h1` and one unnamed `main` on a page, and let anything that scrolls be
reached with Tab. In the code editor Tab indents, and Escape then Tab moves on.

## The player page

Simulations are real Python, which could reach the page it runs in. So the app never runs them itself. It embeds
`<iframe sandbox="allow-scripts" src="/player/">`, never with `allow-same-origin`, and talks to it only with
`postMessage` ([C9](../../docs/CONTRACTS.md)). In `src/app/player`:

- `PlayerHost` reads only messages from its own iframe, checks and bounds everything in them (`protocol.ts`), and holds its
  own messages until the page says `ready`. Each load has an ID, and what the page says about an older one is dropped.
- For a replay the host answers only requests for the recording's own files, with the person's credentials, at most six at a
  time. The page never gets a token.
- A recording to save is checked and its size limited (`recording.ts`) before it is uploaded.

The app's own Content-Security-Policy has no inline scripts, `eval`, workers or WebAssembly, and no fonts from elsewhere.
