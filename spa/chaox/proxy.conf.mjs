// The dev server's proxy (`npm start`): /api and /mcp to the API, and /player to a server that serves the player page
// (sandbox/) with its headers, such as the frontend of `docker compose up` or sandbox/test/server.mjs. Both
// keep the browser's Host header, which the player page's Content-Security-Policy names.
const api = process.env.CHAOX_API_URL || 'http://localhost:5080';
const player = process.env.CHAOX_PLAYER_URL || 'http://localhost:8080';

export default {
  '/api': { target: api },
  '/mcp': { target: api },
  '/.well-known/oauth-protected-resource': { target: api },
  '/player': { target: player },
};
