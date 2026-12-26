#!/usr/bin/env node
// Test server for the sandbox, on 127.0.0.1:
//
//   :PORT/player/      sandbox/dist with the production headers (test/headers.mjs), like nginx serves it
//   :PORT/host/        a host page that embeds the player as <iframe sandbox="allow-scripts"> (test/host/)
//   :PORT/api/         a stand-in for the app's API: records each request (cookies included), no CORS
//   :PORT+1/           an "external" origin that records each request and allows any origin to read it
//   :PORT/__requests   what /api/ and the external origin received (GET; DELETE clears)
//   :PORT/mcp/         the MCP App (C14) as agent hosts frame it: player.html (the page chaox mcp serves, from
//                      runtime/src/chaox/mcp/) with the MCP Apps default CSP, and hosted.html, a page that loads
//                      /player/mcp-app.js as hosted servers' does; /mcp-files/ serves a recording like signed
//                      file links (any origin may read it; ?expired answers 403); both are recorded
//
// SANDBOX_THROTTLE_MBPS and SANDBOX_LATENCY_MS slow /player/ down like a network link (one shared
// bandwidth for all responses, plus a delay before each), for load-time measurements.
//
// Ports default to 17715/17716 (SANDBOX_TEST_PORT). With SANDBOX_PLAYER_UPSTREAM set to the frontend
// image's URL (e.g. http://127.0.0.1:17719), /player/ is proxied there instead, with the browser's Host
// header, so the tests check what nginx serves.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nginxPath, playerHeaders, requestHost } from './headers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
// SANDBOX_DIST serves another build (npm run measure compares two builds that way).
const DIST = process.env.SANDBOX_DIST ? normalize(process.env.SANDBOX_DIST) : join(HERE, '..', 'dist');
const HOST = join(HERE, 'host');
const MCP_PAGE = join(HERE, '..', '..', 'runtime', 'src', 'chaox', 'mcp', 'player.html');
const MCP_FILES = join(HERE, 'fixtures', 'mcp-run');
const PORT = Number(process.env.SANDBOX_TEST_PORT ?? 17715);
const EXTERNAL_PORT = PORT + 1;
const UPSTREAM = process.env.SANDBOX_PLAYER_UPSTREAM ? new URL(process.env.SANDBOX_PLAYER_UPSTREAM) : null;
const BYTES_PER_MS = Number(process.env.SANDBOX_THROTTLE_MBPS ?? 0) * 125; // Mbit/s -> bytes/ms
const LATENCY_MS = Number(process.env.SANDBOX_LATENCY_MS ?? 0);

let linkFreeAt = 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sends body through the simulated link: latency first, then chunks at the shared bandwidth. */
async function sendThrottled(res, body) {
  if (LATENCY_MS) await sleep(LATENCY_MS);
  if (!BYTES_PER_MS || !body) return res.end(body);
  for (let offset = 0; offset < body.length; offset += 16384) {
    const chunk = body.subarray(offset, offset + 16384);
    const start = Math.max(performance.now(), linkFreeAt);
    linkFreeAt = start + chunk.length / BYTES_PER_MS;
    await sleep(linkFreeAt - performance.now());
    res.write(chunk);
  }
  res.end();
}

// What the test host page is served with: a strict app-like policy that allows framing the player.
const HOST_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self'; " +
  "connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'";

// What an MCP Apps host applies to a view whose resource declares no domains (spec 2026-01-26), and to the
// hosted page, which declares this server as its resource and connect domain.
const MCP_DEFAULT_CSP =
  "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
  "media-src 'self' data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'";
const mcpHostedCsp = (origin) =>
  `default-src 'none'; script-src 'self' 'unsafe-inline' ${origin}; style-src 'self' 'unsafe-inline' ${origin}; ` +
  `img-src 'self' data: ${origin}; connect-src 'self' ${origin}; frame-src 'none'; object-src 'none'; base-uri 'self'`;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.wasm': 'application/wasm',
  '.zip': 'application/zip',
  '.py': 'text/plain; charset=utf-8',
};

const requests = [];

function record(server, req) {
  requests.push({
    server,
    method: req.method,
    path: req.url,
    origin: req.headers.origin ?? null,
    cookie: req.headers.cookie ?? null,
    secFetchSite: req.headers['sec-fetch-site'] ?? null,
  });
}

async function serveFile(req, res, root, relPath, headers) {
  const path = normalize(join(root, relPath));
  if (path !== root && !path.startsWith(root + sep)) return notFound(res);
  let file = path;
  if (existsSync(file) && (await stat(file)).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file)) return notFound(res);
  const info = await stat(file);
  const accepts = req.headers['accept-encoding'] ?? '';
  // As nginx: a .br sibling only in the immutable location, else the .gz one.
  const brotli =
    /\bimmutable\b/.test(headers['Cache-Control'] ?? '') && existsSync(`${file}.br`) && /\bbr\b/.test(accepts);
  const gzip = !brotli && existsSync(`${file}.gz`) && /\bgzip\b/.test(accepts);
  const encoding = brotli ? 'br' : gzip ? 'gzip' : null;
  const etag = `"${createHash('sha1').update(`${file}:${info.size}:${info.mtimeMs}:${encoding}`).digest('hex').slice(0, 16)}"`;
  const out = {
    ...headers,
    'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
    ETag: etag,
    Vary: 'Accept-Encoding',
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, out);
    return sendThrottled(res, undefined);
  }
  const body = await readFile(brotli ? `${file}.br` : gzip ? `${file}.gz` : file);
  if (encoding) out['Content-Encoding'] = encoding;
  out['Content-Length'] = body.length;
  res.writeHead(200, out);
  await sendThrottled(res, req.method === 'HEAD' ? undefined : body);
}

function proxy(req, res) {
  const upstream = http.request(
    { host: UPSTREAM.hostname, port: UPSTREAM.port, method: req.method, path: req.url, headers: req.headers },
    (response) => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    },
  );
  upstream.on('error', (error) => {
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end(String(error));
  });
  req.pipe(upstream);
}

/** As nginx refuses, on the raw request line: an encoded slash, backslash or dot in a /player/ path. */
const ENCODED_SEPARATOR = /^\/player\/[^?]*%(?:2f|5c|2e)/i;
/** /__nginx/<raw path> sends <raw path> as is, to nginx in proxy mode, or to this server's routing otherwise. */
const RAW_PREFIX = '/__nginx';

function notFound(res) {
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found\n');
}

const main = http.createServer(async (req, res) => {
  const viaPrefix = req.url.startsWith(`${RAW_PREFIX}/`);
  if (viaPrefix) req.url = req.url.slice(RAW_PREFIX.length);
  const raw = req.url.split('?')[0];
  const pathname = nginxPath(raw);
  const url = { pathname };
  try {
    // Everything sent for /player/ (or through /__nginx/) goes to nginx in proxy mode, so its own decoding
    // and guards are tested.
    if (UPSTREAM && (viaPrefix || raw === '/player' || raw.startsWith('/player/'))) return proxy(req, res);
    if (pathname === null) return notFound(res);
    if (ENCODED_SEPARATOR.test(req.url)) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      return res.end('bad request\n');
    }
    if (url.pathname === '/__requests') {
      if (req.method === 'DELETE') requests.length = 0;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(requests));
    }
    if (url.pathname === '/player') {
      res.writeHead(301, { Location: '/player/' });
      return res.end();
    }
    if (url.pathname.startsWith('/player/')) {
      const headers = playerHeaders(url.pathname, requestHost(req.headers));
      return await serveFile(req, res, DIST, url.pathname.slice('/player/'.length), headers);
    }
    if (url.pathname === '/mcp/player.html') {
      res.writeHead(200, { 'Content-Type': TYPES['.html'], 'Content-Security-Policy': MCP_DEFAULT_CSP, 'Cache-Control': 'no-store' });
      return res.end(await readFile(MCP_PAGE));
    }
    if (url.pathname === '/mcp/hosted.html') {
      const origin = `http://${req.headers.host}`;
      res.writeHead(200, { 'Content-Type': TYPES['.html'], 'Content-Security-Policy': mcpHostedCsp(origin), 'Cache-Control': 'no-store' });
      return res.end(`<!doctype html>\n<html><head><meta charset="utf-8"><script src="${origin}/player/mcp-app.js"></script></head><body></body></html>\n`);
    }
    if (url.pathname.startsWith('/mcp-files/')) {
      record('mcp-files', req);
      if (req.url.includes('expired')) {
        res.writeHead(403, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        return res.end('expired\n');
      }
      const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
      return await serveFile(req, res, MCP_FILES, url.pathname.slice('/mcp-files/'.length), headers);
    }
    if (url.pathname.startsWith('/host/')) {
      const headers = { 'Content-Security-Policy': HOST_CSP, 'Cache-Control': 'no-store' };
      if (url.pathname === '/host/' || url.pathname === '/host/index.html') {
        // Cookies the player must never see or send: the browser default (Lax), HttpOnly, and SameSite=None.
        headers['Set-Cookie'] = [
          'host_lax=lax-secret; Path=/',
          'host_httponly=httponly-secret; Path=/; HttpOnly; SameSite=Strict',
          'host_none=none-secret; Path=/; SameSite=None; Secure',
        ];
      }
      return await serveFile(req, res, HOST, url.pathname.slice('/host/'.length), headers);
    }
    // As nginx's guard: only a request sent for /api/ reaches the API (not /player/..%2f..%2fapi/).
    if (url.pathname.startsWith('/api/') && raw.startsWith('/api/')) {
      record('api', req);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ secret: 'api-secret' }));
    }
    notFound(res);
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end(String(error));
  }
});

const external = http.createServer((req, res) => {
  record('external', req);
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': req.headers.origin ?? '*',
    'Access-Control-Allow-Credentials': 'true',
  });
  res.end(JSON.stringify({ external: true }));
});

main.listen(PORT, '127.0.0.1', () => console.log(`sandbox test server http://127.0.0.1:${PORT}/host/`));
external.listen(EXTERNAL_PORT, '127.0.0.1');
