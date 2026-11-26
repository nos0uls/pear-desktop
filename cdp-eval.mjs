// Minimal CDP eval helper: node cdp-eval.mjs <port> <expr>
import http from 'node:http';
import { WebSocket } from 'ws';

const [, , port, expr] = process.argv;

const list = await new Promise((res, rej) => {
  http
    .get(`http://127.0.0.1:${port}/json/list`, (r) => {
      let d = '';
      r.on('data', (c) => (d += c));
      r.on('end', () => res(JSON.parse(d)));
    })
    .on('error', rej);
});

const page = list.find((t) => t.type === 'page');
if (!page) {
  console.error('NO PAGE');
  process.exit(1);
}

const ws = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 256 * 1024 * 1024 });
let id = 0;
const send = (method, params) =>
  new Promise((res, rej) => {
    const msgId = ++id;
    const onMsg = (raw) => {
      const m = JSON.parse(raw);
      if (m.id === msgId) {
        ws.off('message', onMsg);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      }
    };
    ws.on('message', onMsg);
    ws.send(JSON.stringify({ id: msgId, method, params }));
  });

await new Promise((r) => ws.on('open', r));
const result = await send('Runtime.evaluate', {
  expression: expr,
  returnByValue: true,
  awaitPromise: true,
});
console.log(JSON.stringify(result.result?.value ?? result, null, 1));
ws.close();
