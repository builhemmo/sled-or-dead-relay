'use strict';
// Test helpers: an in-process relay on a random local port and a small queued WebSocket client.
process.env.RELAY_QUIET = '1';
const { WebSocket } = require('ws');
const { createRelay } = require('../server.js');

async function startRelay(overrides = {}) {
  const relay = createRelay(overrides);
  const port = await relay.listen(0, '127.0.0.1');
  return { relay, port, url: `ws://127.0.0.1:${port}/ws`, base: `http://127.0.0.1:${port}` };
}

// A client that queues every incoming message so tests can await them in order.
function connect(url, options) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    const queue = [];
    const waiters = [];
    const c = {
      ws, closed: null,
      closedPromise: new Promise((r) => ws.on('close', (code, reason) => {
        c.closed = { code, reason: reason.toString() };
        r(c.closed);
        while (waiters.length) waiters.shift().resolve(null);
      })),
      send(obj) { ws.send(JSON.stringify(obj)); },
      sendData(target, channel, payload) {
        const buf = Buffer.alloc(5 + payload.length);
        buf.writeInt32LE(target, 0);
        buf.writeUInt8(channel, 4);
        Buffer.from(payload).copy(buf, 5);
        ws.send(buf);
      },
      next(timeoutMs = 2000) {
        if (queue.length) return Promise.resolve(queue.shift());
        if (c.closed) return Promise.resolve(null);
        return new Promise((resolve, rej) => {
          const w = { resolve };
          const timer = setTimeout(() => {
            const i = waiters.indexOf(w);
            if (i >= 0) waiters.splice(i, 1);
            rej(new Error('timeout waiting for message'));
          }, timeoutMs);
          w.resolve = (v) => { clearTimeout(timer); resolve(v); };
          waiters.push(w);
        });
      },
      // Resolves to true if no message arrives within ms.
      async silent(ms = 200) {
        if (queue.length) return false;
        try { await c.next(ms); return false; } catch { return true; }
      },
      close() { ws.close(); return c.closedPromise; },
    };
    ws.on('message', (data, isBinary) => {
      const item = isBinary
        ? { bin: true, from: data.readInt32LE(0), channel: data.readUInt8(4), payload: data.subarray(5).toString() }
        : JSON.parse(data.toString());
      if (waiters.length) waiters.shift().resolve(item); else queue.push(item);
    });
    ws.once('open', () => resolve(c));
    ws.once('error', reject);
  });
}

async function host(url, max = 4) {
  const c = await connect(url);
  c.send({ t: 'host', v: 1, max });
  const msg = await c.next();
  return { c, msg, code: msg && msg.code };
}

// Joins and drains the joined + peer_join messages for already present members.
async function join(url, code, existing) {
  const c = await connect(url);
  c.send({ t: 'join', v: 1, code });
  const joined = await c.next();
  const peers = [];
  if (joined && joined.t === 'joined') {
    for (let i = 0; i < existing; i++) peers.push(await c.next());
  }
  return { c, joined, peers };
}

module.exports = { startRelay, connect, host, join };
