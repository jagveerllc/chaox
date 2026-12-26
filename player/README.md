# @chaox/player

A framework-free player for Chaox simulation runs ([contracts](../docs/CONTRACTS.md), C8). It shows a **live** run, frame by frame as
the browser runtime produces them, or replays a **recording** (C4) written by a server or `chaox run`. It draws
points (with trails, or as a scatter plot with axes), networks, grids, shapes and maps, bars and histograms, metric charts,
value cards and logs on canvas, with a parameters form and playback controls, and exports a recording as WebM, MP4 or GIF, or
as a zip. No framework and no runtime dependencies: one ES module, `dist/player.js`.

The player uses [Apache-2.0](LICENSE). See [NOTICE](../NOTICE) for licensing across the repository.

```ts
import { Player, decodeFrame, recordingFromFiles, recordingFromUrl } from '@chaox/player';

const player = new Player(document.getElementById('player')!, { theme: 'dark' });

// Live: lay out from the channel index, then push each frame the runtime encodes (C3).
player.reset({ channels: info.channels, params: info.params, values: info.values, settings: info.settings });
worker.onmessage = ({ data }) => player.pushFrame(decodeFrame(data.header, data.buffers));
player.on('control', (c) => worker.postMessage(c)); // play, pause, step, reset, speed
player.on('params', (values) => restartWith(values)); // player.params() reads them any time
player.on('change', (values) => worker.postMessage({ type: 'change', params: values })); // live parameters: no restart
player.on('state', (s) => host.postMessage({ type: 'status', ...s })); // playing / paused / ended, step, t, frame
player.on('error', (e) => console.warn(e.source, e.message)); // a chunk or a panel that failed after loading
player.setStatus({ status: 'running', step: 12, t: 1.2 });

// Replay: from files held in memory (the player page's `recording` message) or from a URL.
await player.loadRecording(recordingFromFiles(files, { runJson }), { params: schema });
await player.loadRecording(recordingFromUrl('/recordings/example/'));
```

For the URL example, serve the run directory with `run.json` at `/recordings/example/run.json`.
For a Chaox API recording, use `/api/runs/{runId}/files/` with the actual run ID and any required
credentials. A signed link for one file only authorizes that file.

## API

### `new Player(container, options?)`

Appends the player to `container`.

| Option | Default | |
| --- | --- | --- |
| `theme` | `'dark'` | `'dark'` or `'light'` |
| `injectStyles` | `true` | Add the stylesheet to the document once. Turn it off when the page links `dist/player.css` (e.g. under a CSP without `'unsafe-inline'` styles). |
| `history` | `{ frames: 1000, bytes: 256 MB }` | How much of a live run is kept for scrubbing. The newest frame is always kept. |
| `sceneOnly` | false | For externally synchronized replays. Hides independent controls and shows spatial panels if present. |
| `lowMemory` | Automatic on devices reporting up to 4 GiB of memory | Caps interactive canvas scale at 2× and lowers the default replay cache. Live history, timelines and exports are unchanged. Set `true` or `false` to override. |
| `showStatus` | `true` | Shows how the run is going in the bar. Turn it off when the page around the player says it. |
| `cacheBytes` | 256 MiB, 32 MiB with `lowMemory` | Decoded recording frame budget. Older chunks can be read again. The active chunk and boundary states for sparse channels and trails stay available. |

### Methods (C8)

`player.panels` lists available export panels, including any charts hidden by `sceneOnly`.

| Method | |
| --- | --- |
| `reset(meta: RunMeta)` | Clears everything and lays out panels from `meta.channels` (C2 ChannelIndex); shows a parameters form when `meta.params` (C1 Param JSON) is given, set to `meta.values` (the run's values by name; a name missing there shows its default, which the form's Defaults button goes back to). The player is then in live mode. |
| `pushFrame(frame: Frame)` | Live: draws the frame (on the next animation frame) unless the viewer has scrubbed back, and keeps it in the history. Channels and metrics the index didn't list get panels as they appear. Calling it in replay mode switches to live mode. |
| `addMetrics(rows: MetricRow[])` | Adds metric rows (`{step, t, name, value}`), e.g. from `parseMetricsCsv`. |
| `addLogs(entries: LogEntry[])` | Adds log entries. |
| `setStatus({ status, step?, t?, error? })` | Shows the run status (`loading-runtime`, `ready`, `running`, `paused`, `completed`, `failed`, `time_limit`, ...) and a C1 error (message, phase, line, step, source line, traceback). A status without `error` clears the error. |
| `loadRecording(source, { params?, paramsReadOnly? })` | Replays a C4 recording: reads run.json, metrics.csv and logs.jsonl, shows the first frame and resolves. Frame chunks are fetched when playback or seeking needs them. `params` is the parameter schema (run.json holds only the values), to show the form; with `paramsReadOnly`, the run's values are listed as text instead, for a host that doesn't run the recording again when they change. Rejects with a `FormatError` (or the source's error) when the recording can't be read, and with an `AbortError` when a later `reset`, `loadRecording` or `destroy` replaces it, even if the source never answers. |
| `on('control', cb)` | Live mode only: the viewer pressed play, pause, step or reset, or changed the speed (`{ action, value? }`). The host runs the simulation, so the player doesn't act on these itself; it shows Pause while the status is `running`. Returns an unsubscribe function. |
| `on('params', cb)` | The parameters form committed a change; `cb` gets every current value (`{ name: value }`), and the host starts the run again. Returns an unsubscribe function. |
| `on('change', cb)` | Live mode: parameters with `live: true` got new values after the run's first step; `cb` gets those only, at most ten times a second. The host passes them to the run, whose next frame says so in `changed`. Without a listener they come as `params`, like the others. Returns an unsubscribe function. |
| `destroy()` | Removes the player and stops drawing; pending loads reject with `AbortError` (even when the source never answers), and the signal passed to the source's reads aborts, so no further chunk is fetched or decoded. Later calls do nothing. |

A listener that throws is logged with `console.error` and doesn't affect the player or the other listeners.

### Additions to C8

| Member | |
| --- | --- |
| `setTheme(theme)` | Switches between dark and light. |
| `setFill(fill)` | `true` fills the height of the container: the picture in the main column, parameters, charts, values and the log beside it. `false` (the default) stacks them at their own height. |
| `setChannels(index)` | Merges a newer channel index without clearing data, e.g. metric groups known only after `setup()` ran. Existing panels (and their pan/zoom) stay. |
| `play()`, `pause()`, `step()` | Replay playback, as the buttons do (the host's C9 `control` messages map to these). No effect in live mode. |
| `setSpeed(x)` | The playback speed (the speed select shows it, even one it doesn't list). |
| `on('state', cb)` | The mode, `playback` (`'playing'`, `'paused'` or `'ended'`), shown frame, step, t, `following` or speed changed. Live: playing while the status is `running`, ended once it is `completed`, `failed`, `time_limit`, `canceled` or `error`. Replay: ended at the last frame. Returns an unsubscribe function. |
| `on('error', cb)` | A problem after `loadRecording` resolved: `{ source: 'recording', message, error }` for a chunk that failed to load or decode (also shown in the player), or `{ source: 'render', channel, message, error }` for a panel that failed to draw (that panel says so; the others still draw). |
| `params()` | The parameters form's current values: the run's values (replay) or the defaults until the viewer changes them; `{}` without a form. |
| `await seekStep(step)` | Finds the actual recorded frame at or immediately before the requested simulation step, clamped to available history. After it resolves, use `player.state.step` for the shown step. A superseded request rejects with `AbortError`. |
| `seek(i)` | Shows frame `i`: 0 is the first recorded frame, or the oldest frame kept in a live history. |
| `state` | `{ mode, playback, frame, frames, step, t, playing, following, speed }` (what `'state'` listeners get). |
| `element` | The player's root element (`.cxp`). |

### Decoding and parsing

| Function | |
| --- | --- |
| `decodeFrame(header, buffers)` | A C3 frame: `header` is the JSON object (or its text), `buffers[i]` the bytes of `$buf: i` (ArrayBuffer or typed array). Arrays become `NDArray`s: `{ dtype: 'f32' \| 'i32', shape, data: Float32Array \| Int32Array }`, read little-endian (views when aligned, copies otherwise). Checks every shape and reference a renderer relies on. |
| `decodeChunk(gz, { maxBytes? })` | The frames of a `.cxf.gz` chunk (C4), decompressed with `DecompressionStream('gzip')`. Refuses chunks that decompress to more than `maxBytes` (128 MB), and buffer entries that overlap (every array is copied out, so repeated ranges would multiply a small chunk); the copies count against `maxBytes` too. `decodeCxf(bytes, { maxBytes? })` does the same for an uncompressed chunk. |
| `parseMetricsCsv(text)` | Reads metrics.csv rows (`step,t,name,value`, RFC 4180 quoting). Empty or non-finite values are `null`. `forEachMetricRow(text, cb, info?)` streams rows without building objects. Pass `readRunJson(manifest)` as `info` to check C4 row counts, termination and step order. A declared metrics file requires `metrics.rows`, and a nonempty one also requires `steps_completed`. Use the results only after a successful return. |
| `parseLogsJsonl(text)` | logs.jsonl entries. |
| `readRunJson(object)` | What the player reads from run.json (channels, chunks, files, status, error, params); refuses formats other than `chaox-run/1`. |
| `layoutFromIndex(index)` | The panel layout for a channel index (spatial panels, one chart per metric group, ungrouped metric or bars channel, value cards). |
| `exportPanels(index)` | The panels a video or image of a recording with this channel index shows, in layout order: `{ id, kind: 'spatial' \| 'chart' \| 'value', title, channel? }`. An `id` in `panels` keeps exactly that panel: `channel:<name>` for a spatial channel, bars or a value card (even one named like a metric group), the chart's id for a chart of metrics. Like the player, it reads at most 256 channels. |

Malformed input (a bad magic, truncated gzip or blob, an unknown dtype, a `$buf` out of range, a buffer whose
length doesn't match its shape, edges referring to missing nodes, a per-item list of the wrong length, a network
of more than 250,000 nodes, more than 50,000 shapes or 10,000 bars, a CSV row that isn't numbers...) throws a
`FormatError` with a message that says where; nothing is drawn from it.

**Limits.** The player lays out at most 256 channels (C1 allows 64 per run) and notes how many it left out;
frames and metric rows for those are ignored. Names are plain data everywhere: a channel called `constructor` or
`__proto__` is just a channel.

### Recording sources

A `RecordingSource` is `{ runJson(options?): Promise<object>, file(path, options?): Promise<ArrayBuffer> }`. The
player passes `options.signal`, an `AbortSignal` that aborts when it no longer needs the file (it was destroyed,
or loads another recording); a source should stop the transfer then, and may reject. The player page's lazy
replay (C9) implements this interface over `postMessage`.

- `recordingFromFiles(files, { runJson? })`: files in memory, as `{ path: ArrayBuffer | typed array | string }` or
  a `Map`. Pass `runJson` when run.json isn't among the files.
- `recordingFromUrl(base, { init?, fetch? })`: fetches `<base>/run.json`, `<base>/frames/000000.cxf.gz` and so on;
  `init` goes to every fetch (credentials, headers, a signal of your own, combined with the player's).

File names from run.json are untrusted: `checkRecordingPath` allows only relative paths of plain segments (no
`..`, no absolute paths or URLs) before anything is fetched.

## Exports (C17)

```ts
const blob = await player.exportVideo({ format: 'webm', title: 'Epidemic', signal }, ({ frame, frames }) => bar(frame / frames));
const zip = await exportRecording(source, { signal, onProgress: ({ files, total }) => bar(files / total) });
const formats = await exportFormats(); // e.g. ['webm', 'mp4', 'gif']: what this browser can make
const png = await player.exportImage({ width: 800 }); // the last frame as a still image
```

`player.exportVideo(options, onProgress?)` turns the loaded recording into a video. It resolves with a Blob of type
`video/webm`, `video/mp4` or `image/gif`. The frames are drawn off screen with the player's own panels and charts, at
the size of their place in the video (it never captures the screen), and encoded one at a time; what the player shows
isn't touched.

| Option | Default | |
| --- | --- | --- |
| `format` | | `'webm'` (VP9, else VP8), `'mp4'` (H.264), or `'gif'` |
| `fps` | `30` | Video frames per second, 1–60 (GIF 1–50). Each recorded frame is one video frame, so 30 fps plays like the player at 1×. |
| `width`, `height` | 1280 × 720, GIF 640 × 360 | Pixels, 64 to 1920 a side (GIF 800). Given one, the other keeps 16:9. Video sides are rounded down to even numbers. |
| `from`, `to` | the whole run | The first and last recorded frame, as indexes like `seek(i)` |
| `panels` | `'all'` | `'all'`, `'spatial'`, `'charts'`, or a list: the ids `exportPanels` gives (`channel:flock`, `group:SIR`, `metric:x`), channel names or metric names |
| `title` | none | Drawn at the top left, next to the frame's step and time |
| `signal` | | An AbortSignal: the export stops and rejects with an `AbortError` |

- **Layout.** The spatial panels share the top two thirds (or the whole frame), and the charts and value cards the
  rest. Each panel has its title, its color legend and its count. Charts show the whole run with a cursor at the
  frame's time, as in the player.
- **Caps.** A video holds at most 3,600 frames (2 minutes at 30 fps) and a GIF 600. A longer range is sampled evenly
  down to the cap (the first and last frames stay), so it plays faster rather than failing. Sizes and rates out of
  range are a `RangeError`.
- **Codecs.** WebM and MP4 use WebCodecs' `VideoEncoder`, with a keyframe every 2 seconds. Without WebCodecs, or
  without an encoder for the codec (some browsers have no H.264), it rejects with an `UnsupportedError` that says
  so; `exportFormats()` tells you beforehand. Browsers offer WebCodecs only on secure pages (https or localhost).
  GIFs work everywhere.
- **GIF.** A color table per frame (up to 256 colors), by median cut over a 15-bit histogram. Colors that cover much
  of a frame (backgrounds, surfaces, text) keep their exact value, and frames with at most 256 colors are exact. No
  dithering. Each frame stores only the rectangle that changed, and an unchanged frame lengthens the previous delay.
- **Memory.** One frame is drawn at a time. The recording is read again through its source, in order, holding the
  decoded chunk being drawn and the next one. Only the encoded output grows.
- **Errors.** It rejects with an `AbortError` when the signal aborts, or when the player loads another recording or is
  destroyed. Without a loaded recording it rejects with an `Error`. A panel that fails to draw says so in the video
  and is reported on `'error'`.

`player.exportImage(options?)` draws one frame of the loaded recording off screen the same way, and resolves with a
PNG (`image/png`, encoded by the browser's canvas). The web app uses it for simulation thumbnails.

| Option | Default | |
| --- | --- | --- |
| `frame` | the last frame | The recorded frame, as an index like `seek(i)` |
| `width`, `height` | 640 × 400 | Pixels, 64 to 1920 a side. Given one, the other keeps 16:10. |
| `panels`, `title`, `signal` | | As for videos |

It reads the recording again through its source as far as that frame needs (its chunk, and the end states of the
chunks before it), so spatial panels scale to the values of those chunks. Options out of range are a `RangeError`; an
abort, another load or `destroy()` reject it with an `AbortError`. The runtime's example recordings come out at 25 to
65 KB at 640 × 400.

`exportRecording(source, { signal?, onProgress? })` resolves with a store-only zip (`application/zip`) of the
recording's files: run.json, sim.py, metrics, logs, every frame chunk, and other files run.json names (such as
`llm.jsonl`) when the source has them. The paths come from run.json and are checked before anything is fetched.
Extracted, it is a run directory that `chaox.read_run` reads. Without Zip64, a zip holds at most 4 GiB.

**Still no runtime dependencies.** The WebM and MP4 muxers, the GIF encoder (quantiser and LZW) and the zip writer
are written here, from the Matroska, ISO BMFF, GIF89a and zip specifications. Nothing third-party is bundled. They add
about 31 KB to `dist/player.js` (99.5 KB to about 132 KB minified; 34.8 KB to 47 KB gzipped). The two muxers are
6 KB of that, against 62 KB for the minified builds of the MIT-licensed `webm-muxer` 5.1.4 (30 KB) and `mp4-muxer`
5.2.2 (32 KB).

## What it draws

Panels come from the channel index, in its order: spatial panels (points, network, grid, shapes), then charts (metrics and
bars), value cards and the log. Unknown kinds are listed, not drawn.

- **Coordinates.** `bounds = (xmin, ymin, xmax, ymax)` is fitted into the panel with one scale for x and y, y up.
  Without bounds, points fit the union of every position shown so far (so the view doesn't jitter), networks and
  shapes fit their current extent and grids span `(0, 0, cols, rows)`. Drag with the mouse to pan and scroll to zoom. On touchscreens,
  swipe to scroll or enable **Pan** to drag and pinch. **Fit** resets the view and turns touch panning off.
  Double-click also resets the view. With a panel focused, arrow keys pan, `+`/`-` zoom and `0` resets.
- **Colors.** One CSS color, one per item, one number, or one number per item. Numbers map through the palette
  (viridis, magma, inferno, plasma, cividis, turbo, gray, coolwarm and cyclic bearing) over `vmin`/`vmax`, or over
  the running min/max of what the player has seen for that channel; with only one of `vmin`/`vmax` given, the
  seen bound stays on its side of it. In a degenerate range (all values equal, or vmin >= vmax), values above it
  get the top color and the rest the bottom one; NaN is drawn gray. A legend shows the range.
- **Inspect.** Tap a point, node, cell or shape to inspect it. Use the previous/next buttons or `[` and `]`
  to move through the visible layers. Escape clears selection. Point IDs track a particular item across
  changes in row order. Anonymous points and network nodes are inspected by index. Sight uses recorded
  float32 positions and strict positive distances under the radius. At most 300 connections are highlighted.
  Grid cells show their row, column and value. Items and cells in a named state say its name.
- **Scenes.** Points and shapes with `layer_on` share a named base panel's pan and zoom. Each can be toggled.
  Exports include all declared layers of a selected base and omit transient inspection marks.
  `heading` draws directional arrows in radians. `person` and `station` glyphs support occupancy views.
  Above 3,000 points the renderer uses dots. Named states (`states` with `state_colors`) use their own colors, with a
  key under the picture and in exports.
- **Seek.** Select a metric chart time, focus it and use arrow keys or Home/End, or select a log timestamp.
  For a metric sampled more often than the scene, charts show the selected step while the toolbar identifies
  the preceding sampled frame. Regular `seek(i)` continues to count frames.
- **Points.** `size` is a radius in pixels (one or per point; a default by count). `label` is one text per
  point, or one for all (drawn for up to 300 points). `trail: k` draws each point's
  last k positions as fading lines; a segment that jumps more than 30% of the world (a wrap-around) is skipped.
  Up to 15k points are drawn as anti-aliased circles batched by color; above that, as discs written straight
  into the canvas pixels. 250k points with trails draw in about 20 ms in headless Chromium.
- **Scatter plots.** Points with `x_label` or `y_label` get axes with numbers, and a scale each for x and y. Panning and
  zooming stay between the axes. Points on the edge are drawn whole.
- **Shapes.** Lines, arrows and areas (with holes) in the channel's order, up to 50,000 shapes with a million points in all.
  Points less than 0.4 px apart are skipped, so a detailed map stays quick when it is drawn small. A label is drawn in the
  middle of an area where it fits. A map's coordinates are drawn as they come, without a projection.
- **Networks.** Edges and nodes, with arrowheads for small directed graphs and labels for small ones. Without
  `pos`, a force layout (many-body repulsion, link springs) runs in short slices between frames and keeps node
  positions across frames; it reheats only when the edges change.
- **Grids.** Row 0 at the bottom (y = ymin), one pixel per cell scaled without smoothing. A side of more than
  8192 cells (more than a canvas can hold) is sampled down to fit, and the panel says so.
- **Metrics.** One chart per group (ungrouped metrics get their own), over time t, with current values in the
  legend. `null` values are gaps. A cursor marks the shown frame and dims what comes after it; hovering reads
  values off the chart.
- **Bars.** One bar per value, with a name under each or a range of numbers along the axis (a histogram). The value axis
  grows with the bars and stays while they fill at least half of it, so it doesn't jitter. Hover over a bar, tap it or use the
  arrow keys to read it.
- **Values.** A number or text big, an object as a key/value list, a list of records as a table, else JSON.
- **Logs.** The entries up to the shown step (the newest 500).

**Live history.** Every channel but logs holds its value until emitted again, so frames that drop out of the history leave
their payloads behind: a channel emitted once at setup keeps showing. An array that didn't change since the frame before is
kept once.

**Replay.** Chunks are fetched and decoded only when needed, the next one ahead of playback. Each recorded frame
carries only the channels emitted since the previous one, so seeking far ahead reads the chunks in between once:
in order, one decoded chunk at a time (its end state is kept, its frames are dropped), fetching the compressed
bytes of at most two chunks ahead. Seeking back reuses the kept end states. At 1× playback shows 30 recorded
frames per second (speeds 0.25× to 8×).

## Styling

The player brings its own stylesheet, scoped under `.cxp`: dark surfaces and a violet accent as in the Chaox UI
kit, Inter for UI text and a monospace face for numbers (it uses the fonts if the page provides them and falls
back to system fonts; it never loads fonts itself). By default the Player adds a `<style id="cxp-styles">` to the
document, which needs `style-src 'unsafe-inline'` under a CSP; otherwise link `dist/player.css` (also exported as
`@chaox/player/player.css`) and pass `injectStyles: false`. Colors are CSS custom properties on `.cxp`
(`--cxp-bg`, `--cxp-surface`, `--cxp-accent`, `--cxp-plot`, `--cxp-series-1`...), so a page can override them. The
layout follows the player's own width (container queries), down to phone width.

**Accessibility.** Controls are native buttons, a select and a range input with labels; the frame slider has a
text value (`step 12 / 600 · t 1.2`), the status is a live region and errors are alerts. With focus in the player
(outside a control), Space or `k` plays and pauses, `,` and `.` step.

**Security.** Text from a simulation (channel names, values, logs, errors) only goes into `textContent`; lint
forbids `innerHTML`. Values are rendered at most 20 levels deep, whatever their nesting. The player makes no
requests of its own except through the `RecordingSource` it's given.

## Development

```bash
npm ci
npm run lint        # eslint + prettier --check
npm run typecheck
npm test            # vitest: decoders, parsers, colors, layout, stores, replay, the Player in jsdom, exports
                    # (GIF decoded back, muxer and zip structure, caps, abort)
npm run build       # dist/player.js (+ .map), dist/player.d.ts, dist/player.css
npm run test:e2e    # builds, then Playwright (headless Chromium): every channel kind draws, controls, 250k points,
                    # exports played back by <video> and decoded by ImageDecoder
```

`npx playwright install chromium` fetches the browser once. Fixtures are made by a small TypeScript encoder written
from C3/C4 (`test/fixtures/encoder.ts`); `test/fixtures/interop/` holds recordings written by the runtime's own
`chaox run` (regenerate with `scripts/interop-fixtures.sh path/to/runtime`), which both test suites replay.
