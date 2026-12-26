// A host page like the web app: it embeds the player page and talks to it with postMessage (C9). Tests
// drive it through window.host. It also holds secrets the player must never reach.
document.cookie = 'host_js=js-secret; Path=/; SameSite=Lax';
localStorage.setItem('token', 'local-storage-secret');
sessionStorage.setItem('token', 'session-storage-secret');
const db = indexedDB.open('host-db', 1);
db.onupgradeneeded = () => db.result.createObjectStore('kv').put('indexeddb-secret', 'token');

const params = new URLSearchParams(location.search);
const received = [];
let iframe = null;

function describe(data) {
  // ArrayBuffers are reported by size, so tests can read messages with page.evaluate.
  const out = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === 'files' && value && typeof value === 'object') {
      out.files = Object.fromEntries(
        Object.entries(value).map(([path, buffer]) => [path, buffer instanceof ArrayBuffer ? buffer.byteLength : -1]),
      );
    } else {
      out[key] = value;
    }
  }
  return out;
}

window.addEventListener('message', (event) => {
  // Accept only the player iframe's messages, as C9 requires of hosts.
  if (!iframe || event.source !== iframe.contentWindow) return;
  const data = event.data;
  if (!data || data.chaox !== 1) return;
  if (data.type === 'recording') window.host.lastRecording = data;
  received.push({ ...describe(data), at: performance.now() });
  if (data.type === 'file-request') answerFileRequest(data);
});

// Lazy replay: the host serves the recording file by file (window.host.lazy holds the files and failures).
function answerFileRequest({ id, path }) {
  const lazy = window.host.lazy;
  if (!lazy) return;
  const data = lazy.files[path];
  if (!data || lazy.failures.includes(path)) {
    window.host.send({ type: 'file', id, path, error: 'not found' });
  } else {
    const copy = data.slice(0);
    window.host.send({ type: 'file', id, path, data: copy }, [copy]);
  }
}

window.host = {
  received,
  lastRecording: null,
  start(src = '/player/') {
    iframe = document.createElement('iframe');
    // ?sandbox=none frames it without the attribute (the page's own CSP still sandboxes it).
    const sandbox = params.get('sandbox') ?? 'allow-scripts';
    if (sandbox !== 'none') iframe.setAttribute('sandbox', sandbox);
    iframe.src = src;
    iframe.width = '800';
    iframe.height = '600';
    window.host.startedAt = performance.now();
    document.getElementById('frames').append(iframe);
  },
  send(message, transfer = []) {
    iframe.contentWindow.postMessage({ chaox: 1, ...message }, '*', transfer);
  },
  sendRecording(runJson, files) {
    const buffers = Object.fromEntries(Object.entries(files).map(([path, text]) => [path, new TextEncoder().encode(text).buffer]));
    window.host.send({ type: 'recording', runJson, files: buffers }, Object.values(buffers));
  },
  /** Starts the player and loads `source` as soon as it is ready, without a round trip through the tests. */
  startAndLoad(source, load = {}, extra = []) {
    const onReady = (event) => {
      if (!iframe || event.source !== iframe.contentWindow || event.data?.type !== 'ready') return;
      window.removeEventListener('message', onReady);
      window.host.send({ type: 'init', mode: 'live' });
      for (const message of extra) window.host.send(message);
      window.host.send({ type: 'load', source, ...load });
    };
    window.addEventListener('message', onReady);
    window.host.start();
  },
  /** What the last exported recording holds, for assertions. */
  inspectRecording() {
    const files = window.host.lastRecording?.files ?? {};
    const text = (path) => (files[path] ? new TextDecoder().decode(files[path]) : null);
    return {
      paths: Object.keys(files).sort(),
      runJson: text('run.json') && JSON.parse(text('run.json')),
      metrics: text('metrics.csv'),
      logs: text('logs.jsonl'),
      source: text('sim.py'),
      chunkHeads: Object.entries(files)
        .filter(([path]) => path.endsWith('.cxf.gz'))
        .map(([, buffer]) => Array.from(new Uint8Array(buffer, 0, 4))),
    };
  },
  /** Replays the last exported recording in the player (init replay, then the recording message). */
  replayLast(params) {
    const files = window.host.lastRecording.files;
    const copy = Object.fromEntries(Object.entries(files).map(([path, buffer]) => [path, buffer.slice(0)]));
    const runJson = JSON.parse(new TextDecoder().decode(copy['run.json']));
    window.host.send({ type: 'init', mode: 'replay', theme: 'light' });
    window.host.send({ type: 'recording', runJson, files: copy, ...(params ? { params } : {}) }, Object.values(copy));
  },
  /** Replays the last exported recording lazily; `failures` are paths the host answers with an error. */
  replayLastLazy(params, failures = [], runJsonPatch = {}) {
    const files = window.host.lastRecording.files;
    const runJson = { ...JSON.parse(new TextDecoder().decode(files['run.json'])), ...runJsonPatch };
    window.host.lazy = { files, failures };
    window.host.send({ type: 'init', mode: 'replay' });
    window.host.send({ type: 'recording', runJson, lazy: true, ...(params ? { params } : {}) });
  },
  /** The files that failed can be sent from now on. */
  repair() {
    window.host.lazy.failures = [];
  },
  addSibling() {
    const sibling = document.createElement('iframe');
    sibling.src = '/host/sibling.html';
    document.getElementById('frames').append(sibling);
  },
};

if (params.has('autostart')) window.host.start();
