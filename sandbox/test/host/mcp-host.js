// A stand-in for an MCP Apps host (spec 2026-01-26): it frames the Chaox MCP App as <iframe sandbox="allow-scripts">,
// answers ui/initialize, sends tool input and results, and answers the app's tools/call requests from a queue the
// tests fill. Everything the app sends is kept in mcpHost.received.

let iframe = null;
let nextId = 1000;

window.mcpHost = {
  received: [],
  calls: [],
  /** tools/call answers, in order: a CallToolResult, or {delayMs, result}. */
  responses: [],
  context: { theme: 'dark', containerDimensions: { maxHeight: 4000 } },
  capabilities: { serverTools: {}, openLinks: {}, logging: {} },
  initialized: false,
  start(src = '/mcp/player.html') {
    iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.style.width = '900px';
    iframe.style.height = '700px';
    iframe.src = src;
    document.getElementById('frames').append(iframe);
  },
  post(message) {
    iframe.contentWindow.postMessage({ jsonrpc: '2.0', ...message }, '*');
  },
  notify(method, params) {
    window.mcpHost.post({ method, params });
  },
  request(method, params) {
    const id = nextId++;
    window.mcpHost.post({ id, method, params });
    return id;
  },
  toolInput(args) {
    window.mcpHost.notify('ui/notifications/tool-input', { arguments: args });
  },
  toolResult(result) {
    window.mcpHost.notify('ui/notifications/tool-result', result);
  },
  /** A sibling frame that posts a forged tool result to the app (which must ignore it). */
  addSibling() {
    const sibling = document.createElement('iframe');
    sibling.src = '/host/mcp-sibling.html';
    document.getElementById('frames').append(sibling);
  },
};

function answer(id, result) {
  window.mcpHost.post({ id, result });
}

window.addEventListener('message', (event) => {
  if (!iframe || event.source !== iframe.contentWindow) return;
  const message = event.data;
  if (!message || message.jsonrpc !== '2.0') return;
  window.mcpHost.received.push({ ...message, at: performance.now() });
  if (typeof message.method !== 'string' || message.id === undefined) {
    if (message.method === 'ui/notifications/initialized') window.mcpHost.initialized = true;
    return;
  }
  switch (message.method) {
    case 'ui/initialize':
      return answer(message.id, {
        protocolVersion: '2026-01-26',
        hostInfo: { name: 'test-host', version: '1.0.0' },
        hostCapabilities: window.mcpHost.capabilities,
        hostContext: window.mcpHost.context,
      });
    case 'tools/call': {
      window.mcpHost.calls.push(message.params);
      const next = window.mcpHost.responses.shift();
      if (!next) return window.mcpHost.post({ id: message.id, error: { code: -32000, message: 'no answer queued' } });
      const delay = next.delayMs ?? 0;
      const result = next.result ?? next;
      setTimeout(() => answer(message.id, result), delay);
      return;
    }
    case 'ui/update-model-context':
    case 'ui/open-link':
      return answer(message.id, {});
    default:
      return window.mcpHost.post({ id: message.id, error: { code: -32601, message: 'not supported' } });
  }
});
