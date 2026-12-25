import { createInterface } from 'node:readline';

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const tools = [
  { name: 'state', description: 'Read your own Codex seat and public game state.', inputSchema: {
    type: 'object', properties: {},
  } },
  { name: 'move', description: 'Perform one legal action from your Codex seat.', inputSchema: {
    type: 'object', properties: { command: { type: 'array', minItems: 1, maxItems: 4, items: {} } },
    required: ['command'],
  } },
];
async function dispatch(request) {
  switch (request.method) {
    case 'initialize':
      return { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'ryuu-practice-seat', version: '1.0.0' } };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools };
    case 'tools/call': {
      const operation = request.params?.name;
      if (!tools.some(tool => tool.name === operation)) throw Error('Unknown practice tool');
      const response = await fetch(process.env.RYUU_CHAT_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json',
          Authorization: 'Bearer ' + process.env.RYUU_CHAT_TOKEN },
        body: JSON.stringify({ operation, command: request.params.arguments?.command }),
      });
      const result = await response.json();
      return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: !!result.error };
    }
    default: throw Error('Method not found');
  }
}
for await (const line of input) {
  try {
    const request = JSON.parse(line);
    if (!Object.hasOwn(request, 'id')) continue;
    let reply;
    try { reply = { result: await dispatch(request) }; }
    catch (error) { reply = { error: { code: -32603, message: error.message } }; }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...reply }) + '\n');
  } catch {}
}
