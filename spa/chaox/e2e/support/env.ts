import type { APIRequestContext, Page } from '@playwright/test';

/** The parts of GET /api/config the specs read. */
export interface PublicConfig {
  signIn: { authority: string; clientId: string };
}

/** Reads the server's runtime config. */
export async function getConfig(request: APIRequestContext): Promise<PublicConfig> {
  const response = await request.get('/api/config');
  if (!response.ok()) {
    throw new Error(`GET /api/config failed with HTTP ${response.status()}`);
  }
  return (await response.json()) as PublicConfig;
}

/**
 * Collects Content-Security-Policy violations the page reports (Chrome logs
 * them to the console), e.g. a script or connect-src the policy doesn't allow.
 */
export function collectCspViolations(page: Page): string[] {
  const violations: string[] = [];
  page.on('console', (message) => {
    if (/Content Security Policy/i.test(message.text())) {
      violations.push(message.text());
    }
  });
  return violations;
}

/** A small simulation of the chaox API: one parameter, a points channel and a metric, 40 steps. */
export const COUNTER_SIMULATION = `import numpy as np
import chaox as cx

params = cx.params(n=cx.integer(5, min=1, max=50, help="Number of walkers"))
cx.settings(steps=40, dt=0.5)


def setup(sim):
    sim.pos = sim.rng.uniform(0, 10, (sim.params.n, 2))
    sim.count = 0


def step(sim, dt):
    sim.pos = (sim.pos + sim.rng.normal(0, 0.2, sim.pos.shape)) % 10
    sim.count += 1
    cx.points("walkers", sim.pos, bounds=(0, 0, 10, 10))
    cx.metric("counter", sim.count)


def summary(sim):
    return {"count": sim.count}
`;

/** Goes on for about a minute, and its speed can change meanwhile. */
export const LIVE_SIMULATION = `import chaox as cx

params = cx.params(speed=cx.number(1.0, min=0.0, max=5.0, live=True), start=0.0)
cx.settings(steps=2000)


def setup(sim):
    sim.x = sim.params.start


def step(sim, dt):
    sim.x += sim.params.speed
    cx.metric("distance", sim.x)
`;

/** Fails in its fifth step, at line 11. */
export const FAILING_SIMULATION = `import chaox as cx

cx.settings(steps=20, dt=1.0)


def setup(sim):
    sim.x = 0


def step(sim, dt):
    sim.x = sim.x + 1 / (4 - sim.step)
    cx.metric("x", sim.x)
`;

/** The line of FAILING_SIMULATION that raises. */
export const FAILING_LINE = 11;

/** Runs for minutes (each step sleeps), so a server run of it can be cancelled. */
export const SLOW_SIMULATION = `import time
import chaox as cx

cx.settings(steps=100000, dt=1.0)


def setup(sim):
    sim.x = 0


def step(sim, dt):
    time.sleep(0.05)
    sim.x += 1
    cx.metric("x", sim.x)
`;

/**
 * Calls one MCP tool on the hosted server (`/mcp`, Streamable HTTP, stateless): initialize, then tools/call. Returns
 * the JSON-RPC result (`structuredContent`, `content`, `isError`), or throws with the HTTP status.
 */
export async function callMcpTool(
  request: APIRequestContext,
  name: string,
  args: Record<string, unknown>,
  key: { Authorization: string }
): Promise<{ structuredContent?: Record<string, unknown>; isError?: boolean }> {
  const post = async (body: object, version?: string) => {
    const response = await request.post('/mcp', {
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(version ? { 'MCP-Protocol-Version': version } : {}),
        ...key,
      },
      data: body,
      timeout: 90_000,
    });
    if (!response.ok()) {
      throw new McpHttpError(response.status(), await response.text());
    }
    return rpcResult(await response.text(), response.headers()['content-type'] ?? '');
  };
  const init = (await post({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'chaox-e2e', version: '1' },
    },
  })) as { protocolVersion?: string };
  return (await post(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
    init.protocolVersion
  )) as { structuredContent?: Record<string, unknown>; isError?: boolean };
}

export class McpHttpError extends Error {
  constructor(
    readonly status: number,
    body: string
  ) {
    super(`/mcp answered HTTP ${status}: ${body.slice(0, 200)}`);
  }
}

/** The result of a JSON-RPC answer, sent as JSON or as server-sent events. */
function rpcResult(text: string, contentType: string): unknown {
  const messages = contentType.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => JSON.parse(line.slice(5)))
    : [JSON.parse(text)];
  const answer = messages.find((m) => 'result' in m || 'error' in m);
  if (!answer || answer.error) {
    throw new Error(`MCP error: ${JSON.stringify(answer?.error ?? messages)}`);
  }
  return answer.result;
}
