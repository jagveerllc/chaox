// The frontend image's nginx serves /player/ with the same headers as the test server (test/headers.mjs),
// so the browser tests prove what production sends. (Run the suite against the image itself with
// SANDBOX_PLAYER_UPSTREAM; see README.md.)

import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { FAIL_CLOSED_CSP, isImmutable, nginxPath, playerCsp } from './headers.mjs';

const docker = new URL('../../docker/nginx/', import.meta.url);
const template = readFileSync(new URL('templates/default.conf.template', docker), 'utf8');
const snippet = readFileSync(new URL('snippets/player-headers.conf', docker), 'utf8');

test('the nginx player CSP matches the test server for named hosts, and fails closed for the rest', () => {
  const map = /map \$chaox_player_host \$chaox_player_csp \{\s*""\s+"([^"]+)";\s*default\s+"([^"]+)";\s*\}/.exec(template);
  expect(map, 'the $chaox_player_csp map').not.toBeNull();
  const [, fallback, named] = map!;
  expect(fallback).toBe(FAIL_CLOSED_CSP);
  expect(playerCsp(undefined)).toBe(FAIL_CLOSED_CSP);
  for (const host of ['localhost:8080', 'chaox.example.com', '127.0.0.1:17715']) {
    expect(named.replaceAll('$chaox_player_host', host)).toBe(playerCsp(host));
  }
});

test('nginx accepts the same hosts as the test server', () => {
  const pattern = /map \$http_host \$chaox_player_host \{\s*"~([^"]+)"/.exec(template)![1];
  const regex = new RegExp(pattern.replace('(?<player_host>', '(?<host>'));
  const named = (host: string) => regex.exec(host)?.groups?.host;
  expect(named('chaox.example.com')).toBe('chaox.example.com');
  expect(named('localhost:8080')).toBe('localhost:8080');
  expect(template).not.toContain('$http_x_forwarded_host');
  for (const host of ['chaox.example.com, internal:8080', '[::1]:8080', 'my_host', 'a b', "x'; script-src *", '']) {
    expect(named(host), host).toBeUndefined();
    expect(playerCsp(host)).toBe(FAIL_CLOSED_CSP);
  }
});

test('with PLAYER_ORIGIN, the player host serves only the player page and the app hosts never serve it', () => {
  // The maps' regex entries, in order (nginx takes the first that matches), applied as nginx would.
  const entries = (name: string) => {
    const map = new RegExp(`map "[^"]+" \\$${name} \\{\\n([\\s\\S]*?)\\n\\}`).exec(template);
    expect(map, `the $${name} map`).not.toBeNull();
    const list = [...map![1].matchAll(/"~(\*?)([^"]+)"\s+(\S+);/g)].map(([, ci, regex, value]) => ({
      regex: new RegExp(regex, ci ? 'i' : ''),
      value,
    }));
    const fallback = /default\s+(\S+);/.exec(map![1])![1];
    return (input: string) => list.find(({ regex }) => regex.test(input))?.value ?? fallback;
  };
  const originOf = entries('chaox_player_origin');
  const site = entries('chaox_site');
  const allowed = entries('chaox_site_allowed');
  const serves = (playerOrigin: string, host: string, uri: string) => {
    const origin = originOf(playerOrigin) === '""' ? '' : playerOrigin.replace(/\/$/, '');
    const originHost = origin.replace(/^https?:\/\//, '');
    return allowed(`${site(`${originHost}|${host}`)}:${uri}`) === '1';
  };

  // Unset (or not a plain origin): everything everywhere, as before.
  for (const playerOrigin of ['', 'https://player.example.net/player/', 'player.example.net']) {
    for (const uri of ['/', '/player/', '/player/page-ABCD1234.js', '/api/runs']) {
      expect(serves(playerOrigin, 'chaox.example.com', uri), `${playerOrigin} ${uri}`).toBe(true);
    }
  }
  const origin = 'https://Player.Example.net';
  for (const host of ['player.example.net', 'PLAYER.example.net']) {
    for (const uri of ['/player/', '/player', '/player/runtime/pyodide-314.0.8/pyodide.mjs', '/health']) {
      expect(serves(origin, host, uri), `${host} ${uri}`).toBe(true);
    }
    for (const uri of ['/', '/index.html', '/api/runs', '/mcp', '/health/ready', '/simulations/x', '/main-ABCD1234.js']) {
      expect(serves(origin, host, uri), `${host} ${uri}`).toBe(false);
    }
  }
  for (const host of ['chaox.example.com', 'player.example.net:8443', '']) {
    for (const uri of ['/player/', '/player', '/player/mcp-app.js']) {
      expect(serves(origin, host, uri), `${host} ${uri}`).toBe(false);
    }
    for (const uri of ['/', '/api/runs', '/health']) {
      expect(serves(origin, host, uri), `${host} ${uri}`).toBe(true);
    }
  }
  // The app's policy may frame that origin, and the check runs before any location is picked.
  expect(template).toMatch(/frame-src 'self' \$chaox_player_origin \$\{CSP_FRAME_SRC\}/);
  expect(template).toMatch(/if \(\$chaox_site_allowed = 0\) \{\s*return 404;\s*\}/);
});

test('the access log omits the query of every signed link (SEC F1)', () => {
  // The map's regex entries, in order (nginx takes the first that matches), applied as nginx would.
  const map = /map \$request_uri \$chaox_logged_uri \{([^}]*)\}/.exec(template);
  expect(map, 'the $chaox_logged_uri map').not.toBeNull();
  const entries = [...map![1].matchAll(/"~([^"]+)"\s+"([^"]+)";/g)].map(([, regex, value]) => ({
    regex: new RegExp(regex),
    value,
  }));
  expect(entries.length).toBeGreaterThanOrEqual(4);
  const logged = (uri: string) => {
    for (const { regex, value } of entries) {
      const groups = regex.exec(uri)?.groups;
      if (groups) return value.replace(/\$(\w+)/g, (_, name: string) => groups[name] ?? '');
    }
    return uri;
  };
  const id = '123e4567-e89b-12d3-a456-426614174000';
  for (const [uri, path] of [
    [`/api/runs/${id}/files/run.json?exp=1&sig=abc`, `/api/runs/${id}/files/run.json`],
    [`/api/runs/${id}/data?what=metrics&format=csv&exp=1&sig=abc`, `/api/runs/${id}/data`],
    [`/api/simulations/${id}/data/cities.csv?version=2&exp=1&sig=abc`, `/api/simulations/${id}/data/cities.csv`],
    [`/api/sweeps/${id}/results?format=csv&aggregate=run&exp=1&sig=abc`, `/api/sweeps/${id}/results`],
    [`/api/sweeps/${id}/results?sig=abc&exp=1`, `/api/sweeps/${id}/results`],
    [`/api/anything/new?a=1&sig=abc`, '/api/anything/new'],
  ]) {
    expect(logged(uri), uri).toBe(`${path}?<query omitted>`);
    expect(logged(uri), uri).not.toContain('abc');
  }
  // Queries without a signature stay, for debugging.
  for (const uri of ['/api/simulations?page=2', `/api/workspaces/me/runs?scratch=true&sweep=${id}`, '/?signature=x']) {
    expect(logged(uri), uri).toBe(uri);
  }
});

test('nginx caches the same files as immutable', () => {
  const pattern = /location ~ "(\^\/player\/[^"]+)"/.exec(template)![1];
  const regex = new RegExp(pattern);
  for (const path of [
    '/player/page-ABCD1234.js',
    '/player/page-style-ABCD1234.css',
    '/player/worker-ABCD1234.js.map',
    '/player/runtime/pyodide-314.0.8/pyodide.asm.wasm',
    '/player/runtime/packages/numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl',
    '/player/runtime/chaox/0123456789abcdef/chaox-0.3.0-py3-none-any.whl',
    '/player/runtime/packages/0123456789abcdef/numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl',
    '/player/runtime/pyodide-314.0.8/python_stdlib-0123456789abcdef.zip',
    '/player/',
    '/player/index.html',
    '/player/runtime/pyodide-lock.json',
    '/player/LICENSE',
  ]) {
    expect(regex.test(path), path).toBe(isImmutable(path));
  }
  // What the build names by content (scripts/build.mjs) is immutable in both.
  for (const path of [
    '/player/runtime/packages/0123456789abcdef/numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl',
    '/player/runtime/pyodide-314.0.8/python_stdlib-0123456789abcdef.zip',
  ]) {
    expect(isImmutable(path), path).toBe(true);
  }
});

test('every /player/ response gets nosniff and CORS for the opaque origin', () => {
  expect(snippet).toContain('add_header Content-Security-Policy $chaox_player_csp always;');
  expect(snippet).toContain('add_header X-Content-Type-Options "nosniff" always;');
  expect(snippet).toContain('add_header Referrer-Policy "strict-origin-when-cross-origin" always;');
  expect(snippet).toContain('add_header Permissions-Policy "camera=(), microphone=(), geolocation=(), payment=()" always;');
  expect(snippet).toContain('add_header Access-Control-Allow-Origin "*" always;');
  expect(template).toMatch(/location \^~ \/player\/ \{[^}]*gzip_static on;/);
});

test('Brotli siblings: nginx serves a .br file by name, as the file it stands for, only where files are immutable', () => {
  const brotli = readFileSync(new URL('snippets/player-brotli.conf', docker), 'utf8');
  expect(brotli).toContain('add_header Content-Encoding "br" always;');
  expect(brotli).toContain('add_header Vary "Accept-Encoding" always;');
  expect(brotli).toContain('include /etc/nginx/snippets/player-headers.conf;');
  // Reached only by the rewrite, with the original's type; declared before the immutable location, which would
  // match the .br name too.
  const wasm = template.indexOf('location ~ "\\.wasm\\.br$" {');
  const js = template.indexOf('location ~ "\\.m?js\\.br$" {');
  const immutable = template.indexOf('location ~ "^/player/(?:[a-z-]+-[A-Z0-9]{8}');
  expect(wasm).toBeGreaterThan(0);
  expect(js).toBeGreaterThan(wasm);
  expect(immutable).toBeGreaterThan(js);
  expect(template.slice(wasm, js)).toMatch(/internal;\s*types \{ \}\s*default_type application\/wasm;/);
  expect(template.slice(js, immutable)).toMatch(/internal;\s*types \{ \}\s*default_type text\/javascript;/);
  const block = template.slice(immutable, template.indexOf('\n        }', immutable));
  expect(block).toContain('rewrite ^ $uri.br last;');
  // The test server does the same.
  const server = readFileSync(new URL('server.mjs', import.meta.url), 'utf8');
  expect(server).toContain("/\\bimmutable\\b/.test(headers['Cache-Control'] ?? '') && existsSync(`${file}.br`)");
});

test('nginx proxies only requests sent for /api/ and /health/, and refuses encoded separators under /player/', () => {
  for (const prefix of ['api', 'health']) {
    expect(template).toMatch(
      new RegExp(`location \\^~ /${prefix}/ \\{[^}]*if \\(\\$request_uri !~ "\\^/${prefix}/"\\) \\{\\s*return 404;`),
    );
  }
  expect(template).toContain('if ($request_uri ~* "^/player/[^?]*%(?:2f|5c|2e)") {');
  const server = readFileSync(new URL('server.mjs', import.meta.url), 'utf8');
  expect(server).toContain('const ENCODED_SEPARATOR = /^\\/player\\/[^?]*%(?:2f|5c|2e)/i;');
  // What the guards are for: nginx (and the test server) would route this to the API.
  expect(nginxPath('/player/runtime/..%2f..%2fapi/whoami')).toBe('/api/whoami');
  expect(nginxPath('/player/%2e%2e/api/whoami')).toBe('/api/whoami');
});

test("the app's own policy allows no WebAssembly and no workers, and frames the player", () => {
  const app = /map "" \$chaox_csp \{\s*default\s+"([^"]+)";/.exec(template)![1];
  expect(app).not.toContain('wasm-unsafe-eval');
  expect(app).not.toContain('worker-src');
  expect(app).toContain("script-src 'self' ${CSP_SCRIPT_SRC};");
  expect(app).toContain("frame-src 'self' $chaox_player_origin ${CSP_FRAME_SRC};");
});

test('only /embed/ may be framed by other sites: the embed policy is the app\'s, without its access to GitHub', () => {
  const app = /map "" \$chaox_csp \{\s*default\s+"([^"]+)";/.exec(template)![1];
  const embed = /map "" \$chaox_embed_csp \{\s*default\s+"([^"]+)";/.exec(template)![1];
  expect(app).toContain("frame-ancestors 'self';");
  expect(embed).toContain('frame-ancestors $chaox_embed_frame_ancestors;');
  expect(app).toContain("connect-src 'self' https://raw.githubusercontent.com ${CSP_CONNECT_SRC};");
  expect(embed.replace('frame-ancestors $chaox_embed_frame_ancestors;', "frame-ancestors 'self';")).toBe(
    app.replace(' https://raw.githubusercontent.com', ''),
  );

  // CSP_EMBED_FRAME_ANCESTORS as nginx maps it: empty, or anything that would end the directive, is the app alone.
  const map = /map "\$\{CSP_EMBED_FRAME_ANCESTORS\}" \$chaox_embed_frame_ancestors \{\n([\s\S]*?)\n\}/.exec(template);
  expect(map, 'the $chaox_embed_frame_ancestors map').not.toBeNull();
  const entries = [...map![1].matchAll(/"~([^"]+)"\s+"([^"]+)";/g)].map(([, regex, value]) => ({
    regex: new RegExp(regex),
    value,
  }));
  expect(/default\s+"\$\{CSP_EMBED_FRAME_ANCESTORS\}";/.test(map![1])).toBe(true);
  // nginx matches no regex against an empty value: it needs its own entry.
  expect(map![1]).toMatch(/^\s*""\s+"'self'";/m);
  const ancestors = (value: string) =>
    value === '' ? "'self'" : (entries.find(({ regex }) => regex.test(value))?.value ?? value);
  expect(ancestors('*')).toBe('*');
  expect(ancestors("'self' https://blog.example.com")).toBe("'self' https://blog.example.com");
  for (const value of ['', '  ', "*; script-src 'unsafe-inline'", 'https://a.example, https://b.example']) {
    expect(ancestors(value), value).toBe("'self'");
  }
  const dockerfile = readFileSync(new URL('../frontend.Dockerfile', docker), 'utf8');
  expect(dockerfile).toContain('CSP_EMBED_FRAME_ANCESTORS="*"');
  expect(dockerfile).toMatch(/NGINX_ENVSUBST_FILTER="[^"]*CSP_\[A-Z_\]\+/);

  // /embed/ serves the app shell with the embed headers: no X-Frame-Options, which would refuse other sites.
  const headers = readFileSync(new URL('snippets/embed-headers.conf', docker), 'utf8');
  const security = readFileSync(new URL('snippets/security-headers.conf', docker), 'utf8');
  expect(template).toMatch(
    /location \^~ \/embed\/ \{\s*root \/tmp\/instance-shell;\s*try_files \/index\.html =404;\s*(?:#[^\n]*\s*)*ssi on;\s*ssi_silent_errors on;\s*add_header Cache-Control "no-store" always;\s*include \/etc\/nginx\/snippets\/embed-headers\.conf;\s*\}/,
  );
  expect(headers).toContain('add_header Content-Security-Policy $chaox_embed_csp always;');
  expect(headers).not.toMatch(/^add_header X-Frame-Options/m);
  // The rest as on every other page.
  const others = (text: string) =>
    text.split('\n').filter((line) => line.startsWith('add_header') && !/Content-Security-Policy|X-Frame-Options/.test(line));
  expect(others(headers)).toEqual(others(security));
  expect(security).toContain('add_header Content-Security-Policy $chaox_csp always;');
  expect(security).toContain('add_header X-Frame-Options "SAMEORIGIN" always;');
  // embed-headers.conf is included there and nowhere else.
  expect(template.match(/include \/etc\/nginx\/snippets\/embed-headers\.conf;/g)).toHaveLength(1);
});
