// A stand-in for a model, for end-to-end tests only: never shipped, no dependencies, not in any image.
// It speaks the OpenAI Chat Completions API with streaming (what Ai:Provider=openai calls) and replays a
// scripted tool-calling conversation, so the in-app agent runs end to end without real keys:
//
//   1. check_simulation with a small random-walk simulation
//   2. run_simulation of it (60 steps)
//   3. propose_code with an explanation that quotes the run's status
//
// The step is the number of tool results since the person's last message, so every turn replays the
// script. A message containing "slow" runs a simulation that sleeps in each step (for the Stop test: the
// run is still going when the person stops). A request without tools gets a plain answer.
//
// A request that doesn't stream is a server run's cx.llm() call (C18): it gets one
// JSON answer. When the system message carries a JSON schema (as cx.llm(schema=...) sends it), the answer
// is a value of that schema, chosen from the prompt so it is the same every time; else a short text.
//
//   POST /v1/chat/completions   the scripted answer, streamed (or not), with token usage
//   GET  /health                200
//   GET  /_calls                every request body so far (for debugging a failing test)
//
// Environment: PORT (8080).
import http from 'node:http';

const port = Number(process.env.PORT ?? 8080);
const calls = [];

const SIMULATION = `"""A random walk, written by the e2e stub model."""
import chaox as cx

params = cx.params(n=cx.integer(40, min=1, max=500, help="Walkers"))
cx.settings(steps=100, dt=1.0)


def setup(sim):
    sim.pos = sim.rng.normal(size=(sim.params.n, 2))


def step(sim, dt):
    sim.pos += sim.rng.normal(scale=0.5, size=sim.pos.shape)
    cx.points("walkers", sim.pos, bounds=(-20, -20, 20, 20))
    cx.metric("spread", float(sim.pos.std()))
`;

const SLOW_SIMULATION = SIMULATION.replace('import chaox as cx', 'import time\n\nimport chaox as cx').replace(
  'def step(sim, dt):\n',
  'def step(sim, dt):\n    time.sleep(0.05)\n'
);

function text(message) {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) return message.content.map((part) => part?.text ?? '').join('');
  return '';
}

/** What to answer: some text and at most one tool call. */
function script(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!Array.isArray(body.tools) || body.tools.length === 0) return { content: 'Hello from the stub model.' };

  // The person's last message (Chaox's own notes to the model start with "(Chaox:").
  let last = -1;
  messages.forEach((message, index) => {
    if (message.role === 'user' && !text(message).startsWith('(Chaox:')) last = index;
  });
  // The person's words follow the editor's fenced context in their message.
  const marker = "The person's message:";
  const full = text(messages[last]);
  const prompt = full.includes(marker) ? full.slice(full.lastIndexOf(marker) + marker.length) : full;
  const results = messages.slice(last + 1).filter((message) => message.role === 'tool');
  const code = /slow/i.test(prompt) ? SLOW_SIMULATION : SIMULATION;

  switch (results.length) {
    case 0:
      return { content: "I'll write a random walk and check it.", call: ['check_simulation', { code }] };
    case 1:
      return { content: 'The check passed; now a short run.', call: ['run_simulation', { code, steps: /slow/i.test(prompt) ? 2000 : 60, seed: 1 }] };
    case 2: {
      let status = 'unknown';
      try {
        status = JSON.parse(text(results[1])).status ?? status;
      } catch {
        // not JSON: say unknown
      }
      return {
        content: `The run ${status}; the walkers spread out as expected.`,
        call: ['propose_code', { code, explanation: `A random walk of 40 walkers. Checked, and a 60-step run ${status}.` }],
      };
    }
    default:
      return { content: 'Done.' };
  }
}

const SCHEMA_RULE = 'Answer with only a JSON value that matches this JSON schema';

/** A value of `schema` (the cx.llm subset), picked by `seed` where the schema leaves a choice. */
function instance(schema, seed) {
  if (!schema || typeof schema !== 'object') return null;
  if ('const' in schema) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[seed % schema.enum.length];
  if (Array.isArray(schema.anyOf)) return instance(schema.anyOf[0], seed);
  let type = Array.isArray(schema.type) ? schema.type.find((t) => t !== 'null') : schema.type;
  if (!type) type = schema.properties ? 'object' : schema.items ? 'array' : 'string';
  switch (type) {
    case 'object':
      return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([k, v], i) => [k, instance(v, seed + i)]));
    case 'array':
      return Array.from({ length: schema.minItems ?? 1 }, (_, i) => instance(schema.items ?? {}, seed + i));
    case 'integer':
    case 'number':
      return schema.minimum ?? 1;
    case 'boolean':
      return seed % 2 === 0;
    case 'null':
      return null;
    default:
      return 'ok'.padEnd(schema.minLength ?? 2, 'k').slice(0, schema.maxLength ?? 50);
  }
}

/** The answer to a cx.llm() call: a value of the system message's schema, or a short text. */
function llmAnswer(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const system = text(messages.find((m) => m.role === 'system'));
  const prompt = text(messages.find((m) => m.role === 'user'));
  const seed = [...prompt].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 1000003, 7);
  const at = system.indexOf(SCHEMA_RULE);
  if (at >= 0) {
    try {
      return JSON.stringify(instance(JSON.parse(system.slice(system.indexOf('\n', at) + 1)), seed));
    } catch {
      // not a schema this stub reads: fall through to text
    }
  }
  return `stub answer: ${prompt.slice(0, 40)}`;
}

function completeLlm(res, body) {
  const answer = llmAnswer(body);
  const prompt = Math.ceil(JSON.stringify(body.messages ?? []).length / 4);
  const completion = Math.ceil(answer.length / 4);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      id: 'chatcmpl-stub',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: body.model ?? 'stub',
      choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
      usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
    })
  );
}

function chunk(res, delta, finish = null, extra = {}) {
  const payload = {
    id: 'chatcmpl-stub',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'stub',
    choices: delta === null ? [] : [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  };
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function streamChat(req, res, body) {
  const answer = script(body);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  chunk(res, { role: 'assistant', content: '' });
  // The text in a few pieces, as a model streams it.
  for (const piece of answer.content.match(/.{1,12}/gs) ?? []) chunk(res, { content: piece });
  if (answer.call) {
    const [name, args] = answer.call;
    const json = JSON.stringify(args);
    const id = `call_${calls.length}`;
    chunk(res, { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] });
    for (let i = 0; i < json.length; i += 200) chunk(res, { tool_calls: [{ index: 0, function: { arguments: json.slice(i, i + 200) } }] });
    chunk(res, {}, 'tool_calls');
  } else {
    chunk(res, {}, 'stop');
  }
  const prompt = Math.ceil(JSON.stringify(body.messages ?? []).length / 4);
  chunk(res, null, null, { usage: { prompt_tokens: prompt, completion_tokens: 40, total_tokens: prompt + 40 } });
  res.end('data: [DONE]\n\n');
}

http
  .createServer((req, res) => {
    const path = new URL(req.url, 'http://stub').pathname;
    if (req.method === 'GET' && path === '/health') return res.end('ok');
    if (req.method === 'GET' && path === '/_calls') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(calls));
    }
    if (req.method !== 'POST' || path !== '/v1/chat/completions') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: `No route ${req.method} ${path}` } }));
    }
    let raw = '';
    req.on('data', (data) => (raw += data));
    req.on('end', () => {
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'The body is not JSON.' } }));
      }
      calls.push(body);
      if (calls.length > 200) calls.shift();
      if (body.stream !== true) return completeLlm(res, body);
      streamChat(req, res, body);
    });
  })
  .listen(port, () => console.log(`AI stub listening on ${port}`));
