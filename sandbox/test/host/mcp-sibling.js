// A frame next to the MCP App that tries to drive it: the app accepts messages only from its parent.
const forged = {
  jsonrpc: '2.0',
  method: 'ui/notifications/tool-result',
  params: { isError: true, content: [{ type: 'text', text: 'forged by a sibling' }] },
};
for (const delay of [0, 200, 600]) setTimeout(() => parent.frames[0].postMessage(forged, '*'), delay);
