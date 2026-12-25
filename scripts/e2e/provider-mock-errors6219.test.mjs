// #6219 (400 only for malformed input) and #6220 (bounded oversized requests).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createProviderMock } from './provider-mock.mjs';

const LIMIT = 16384;
const servers = [];
async function start(options) {
  const server = createProviderMock(options);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { port: server.address().port, base: `http://127.0.0.1:${server.address().port}` };
}
after(() => Promise.all(servers.map(server => {
  server.closeAllConnections();
  return new Promise(resolve => server.close(resolve));
})));

const send = (base, path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
const issue = JSON.stringify({ provider: 'gmail' });

test('an internal failure is a 500 that carries no error text, and the next request is served', async () => {
  let fail = true;
  const { base } = await start({ newId: () => { if (fail) throw new Error('internal-detail-6219'); return 'id'; } });
  const res = await send(base, '/__test/issue', issue);
  assert.equal(res.status, 500);
  assert.equal(await res.text(), '{"error":"internal error"}');
  fail = false;
  assert.equal((await send(base, '/__test/issue', issue)).status, 200);
});

test('malformed input stays a 400, and the next request is served', async () => {
  const { base } = await start();
  for (const [path, body] of [['/__test/issue', '{"provider":'], ['//', issue]]) {
    const res = await send(base, path, body);
    assert.equal(res.status, 400, path);
    assert.deepEqual(await res.json(), { error: 'invalid request' });
  }
  // `null` is valid JSON that carries no fields: still the caller's fault, never a 500.
  assert.equal((await send(base, '/__test/issue', 'null')).status, 400);
  assert.equal((await send(base, '/gmail/connections', 'null')).status, 400);
  assert.equal((await send(base, '/__test/issue', issue)).status, 200);
});

// Sends a chunked body and never finishes it. `flood` keeps writing for as long as the socket allows.
function openSender(port, first, { flood = false } = {}) {
  const frame = data => `${Buffer.byteLength(data).toString(16)}\r\n${data}\r\n`;
  return new Promise(resolve => {
    let received = '';
    let closedByServer = true;
    let next;
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write('POST /__test/issue HTTP/1.1\r\nHost: mock\r\nTransfer-Encoding: chunked\r\n\r\n');
      socket.write(frame(first));
      const filler = frame('a'.repeat(65536));
      const pump = () => {
        if (!flood || socket.destroyed || !socket.writable) return;
        // A full buffer waits for `drain`, so a server that never closes cannot grow this process.
        if (socket.write(filler)) next = setImmediate(pump);
        else socket.once('drain', pump);
      };
      pump();
    });
    const deadline = setTimeout(() => { closedByServer = false; socket.destroy(); }, 5000);
    socket.on('data', data => { received += data; });
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(deadline);
      clearImmediate(next);
      resolve({ received, closedByServer });
    });
  });
}

for (const flood of [false, true]) {
  test(`an oversized sender that ${flood ? 'keeps writing' : 'goes quiet'} gets the 413 and is cut off`, async () => {
    const { port, base } = await start();
    const { received, closedByServer } = await openSender(port, 'a'.repeat(LIMIT + 1), { flood });
    assert.match(received, /^HTTP\/1\.1 413 /);
    assert.match(received, /\r\nconnection: close\r\n/i);
    assert.ok(received.endsWith('{"error":"too large"}'), received);
    assert.equal(closedByServer, true, 'the server must end the connection itself');
    assert.equal((await send(base, '/__test/issue', issue)).status, 200);
  });
}

test('the limit counts bytes, not characters', async () => {
  const { base } = await start();
  const body = JSON.stringify({ provider: 'gmail', pad: 'é'.repeat(9000) });
  assert.ok(body.length < LIMIT && Buffer.byteLength(body) > LIMIT);
  assert.equal((await send(base, '/__test/issue', body)).status, 413);
});

test('a body of exactly the limit is served; one byte more is refused', async () => {
  const { base } = await start();
  const sized = bytes => {
    const empty = JSON.stringify({ provider: 'gmail', pad: '' });
    return JSON.stringify({ provider: 'gmail', pad: 'a'.repeat(bytes - empty.length) });
  };
  assert.equal((await send(base, '/__test/issue', sized(LIMIT))).status, 200);
  assert.equal((await send(base, '/__test/issue', sized(LIMIT + 1))).status, 413);
});
