// The response headers the player page is served with. docker/nginx/templates/default.conf.template sends
// the same ones (test/nginx.spec.ts checks that the two agree).

/**
 * The player page's Content-Security-Policy for a request to `host` (the original Host header, including its port).
 *
 * It is C9's policy with every server source narrowed from 'self' to paths on this server: scripts, styles,
 * fonts and images from /player/, connections to /player/runtime/ only. With 'self', the sandboxed page
 * (and the simulation in its worker) could still send requests to the app's own /api/ with
 * `credentials: "include"`, and the browser attaches the app's SameSite=None cookies to those. The host
 * appears without a scheme, so it matches the page's own scheme.
 *
 * A host that isn't a plain name or IPv4 address with an optional port (an IPv6 literal, a name with "_")
 * can't be written in a CSP source. The policy then fails closed: nothing loads, and the page's static
 * message asks for a host name.
 */
export function playerCsp(host) {
  if (!isNameable(host)) return FAIL_CLOSED_CSP;
  const player = `${host}/player/`;
  return (
    `sandbox allow-scripts; default-src 'none'; script-src ${player} 'wasm-unsafe-eval' blob:; ` +
    `worker-src blob:; connect-src ${host}/player/runtime/; img-src ${player} data: blob:; ` +
    `style-src ${player} 'unsafe-inline'; font-src ${player}`
  );
}

export const FAIL_CLOSED_CSP = "sandbox; default-src 'none'";

export function isNameable(host) {
  return typeof host === 'string' && /^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/.test(host);
}

/** The proxy preserves Host. A client-supplied X-Forwarded-Host is never authoritative. */
export function requestHost(headers) {
  return headers.host;
}

/** Headers for every file under /player/. */
export function playerHeaders(path, host) {
  return {
    'Content-Security-Policy': playerCsp(host),
    'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
    'X-Content-Type-Options': 'nosniff',
    // The page's origin is opaque, so its fetches (Pyodide's lock, wasm, wheels) and module imports are
    // cross-origin requests; the files are public and fetched without credentials.
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': isImmutable(path) ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
}

/** Versioned or content-hashed file names never change; index.html and the package lock are revalidated. */
export function isImmutable(path) {
  return /^\/player\/(?:[a-z-]+-[A-Z0-9]{8}\.(?:js|css)(?:\.map)?|runtime\/(?:pyodide-[0-9][^/]*\/|packages\/|chaox\/[0-9a-f]{16}\/).+)$/.test(
    path,
  );
}

/**
 * The path nginx picks a location by: %XX decoded (%2F included), "." and ".." resolved, slashes merged.
 * null when it climbs above the root. Locations that must only serve their own prefix check the raw URI too,
 * as nginx does (`$request_uri`).
 */
export function nginxPath(rawPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  const parts = [];
  for (const segment of decoded.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return `/${parts.join('/')}${parts.length && /\/\.{0,2}$/.test(decoded) ? '/' : ''}`;
}
