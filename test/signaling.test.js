import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../server/server.js';

async function startServer() {
  const { handler, hub } = createApp({ hubOptions: { leaveGraceMs: 50 } });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    async close() {
      hub.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

/** Minimal SSE client: collects parsed `data:` messages. */
function connect(base, room, { id, secret = `${id}-secret`, role = 'listener', name = id }) {
  const controller = new AbortController();
  const messages = [];
  const waiters = [];
  const q = new URLSearchParams({ id, secret, role, name });
  fetch(`${base}/api/rooms/${room}/events?${q}`, { signal: controller.signal })
    .then(async (res) => {
      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          for (const line of block.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            const msg = JSON.parse(line.slice(6));
            messages.push(msg);
            for (const w of waiters.splice(0)) w();
          }
        }
      }
    })
    .catch(() => {});
  return {
    id,
    secret,
    messages,
    close: () => controller.abort(),
    async next(type, timeout = 2000) {
      const deadline = Date.now() + timeout;
      for (;;) {
        const i = messages.findIndex((m) => m.type === type);
        if (i !== -1) return messages.splice(i, 1)[0];
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${type}`);
        await new Promise((r) => {
          waiters.push(r);
          setTimeout(r, 50);
        });
      }
    },
  };
}

const post = (base, room, body) =>
  fetch(`${base}/api/rooms/${room}/signal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

test('host and listener meet in a room and relay signals', async () => {
  const srv = await startServer();
  try {
    const host = connect(srv.base, 'ROOM42', { id: 'host-aaaaaaaa', role: 'host' });
    const hostWelcome = await host.next('welcome');
    assert.equal(hostWelcome.hostId, 'host-aaaaaaaa');

    const lis = connect(srv.base, 'ROOM42', { id: 'lis-bbbbbbbb' });
    const welcome = await lis.next('welcome');
    assert.equal(welcome.hostId, 'host-aaaaaaaa');
    const joined = await host.next('peer-joined');
    assert.equal(joined.peer.id, 'lis-bbbbbbbb');

    const ok = await post(srv.base, 'ROOM42', { id: lis.id, secret: lis.secret, to: host.id, data: { hello: 1 } });
    assert.equal(ok.status, 200);
    const sig = await host.next('signal');
    assert.deepEqual(sig, { type: 'signal', from: lis.id, data: { hello: 1 } });

    const forged = await post(srv.base, 'ROOM42', { id: lis.id, secret: 'wrong-secret', to: host.id, data: {} });
    assert.equal(forged.status, 403);

    lis.close();
    const left = await host.next('peer-left');
    assert.equal(left.id, 'lis-bbbbbbbb');
    host.close();
  } finally {
    await srv.close();
  }
});

test('a second host is refused, the same host can reconnect', async () => {
  const srv = await startServer();
  try {
    const host = connect(srv.base, 'ROOM43', { id: 'host-cccccccc', role: 'host' });
    await host.next('welcome');
    const other = connect(srv.base, 'ROOM43', { id: 'host-dddddddd', role: 'host' });
    const err = await other.next('error');
    assert.equal(err.code, 'host-exists');

    host.close();
    const again = connect(srv.base, 'ROOM43', { id: 'host-cccccccc', role: 'host' });
    const w = await again.next('welcome');
    assert.equal(w.hostId, 'host-cccccccc');
    again.close();
    other.close();
  } finally {
    await srv.close();
  }
});

test('rejects malformed room codes', async () => {
  const srv = await startServer();
  try {
    const res = await fetch(`${srv.base}/api/rooms/bad!/events?id=xxxxxxxxxx&secret=yyyyyyyyyy`);
    assert.equal(res.status, 400);
  } finally {
    await srv.close();
  }
});
