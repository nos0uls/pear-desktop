import http from 'node:http';
import { WebSocket } from 'ws';

const port = process.argv[2] || '9223';
const seconds = Number(process.argv[3] || 4);

const list = await new Promise((res, rej) => {
  http.get(`http://127.0.0.1:${port}/json/list`, (r) => {
    let d = '';
    r.on('data', (c) => (d += c));
    r.on('end', () => res(JSON.parse(d)));
  }).on('error', rej);
});
const page = list.find((t) => t.type === 'page' && t.url.includes('music.youtube'));
if (!page) { console.error('NO PAGE'); process.exit(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 512 * 1024 * 1024 });
let id = 0;
const pending = new Map();
ws.on('message', (raw) => {
  const m = JSON.parse(raw);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
  }
});
const send = (method, params = {}) => new Promise((res) => {
  const msgId = ++id;
  pending.set(msgId, res);
  ws.send(JSON.stringify({ id: msgId, method, params }));
});

await new Promise((r) => ws.on('open', r));
await send('Profiler.enable');
await send('Profiler.start');
await new Promise((r) => setTimeout(r, seconds * 1000));
const { result } = await send('Profiler.stop');

const nodes = result.profile.nodes;
const byId = new Map(nodes.map((n) => [n.id, n]));
const hits = new Map();
// count self time via hitCount
for (const n of nodes) {
  const name = `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split('/').pop()}:${n.callFrame.lineNumber}`;
  hits.set(name, (hits.get(name) ?? 0) + (n.hitCount ?? 0));
}
const total = [...hits.values()].reduce((a, b) => a + b, 0);
console.log(`total samples: ${total}`);
[...hits.entries()]
  .sort((a, b) => b[1] - a[1])
  .slice(0, 30)
  .forEach(([name, count]) => {
    console.log(`${((count / total) * 100).toFixed(1)}% ${count} ${name}`);
  });
ws.close();
