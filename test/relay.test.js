'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startRelay, connect, host, join } = require('./helpers.js');
const { CODE_ALPHABET } = require('../server.js');

let ctx;
test.beforeEach(async () => { ctx = await startRelay(); });
test.afterEach(async () => { await ctx.relay.shutdown(); });

test('host gets a 5-char code from the safe alphabet and id 1', async () => {
  const { c, msg } = await host(ctx.url, 4);
  assert.equal(msg.t, 'hosted');
  assert.equal(msg.id, 1);
  assert.match(msg.code, /^[A-Z2-9]{5}$/);
  for (const ch of msg.code) assert.ok(CODE_ALPHABET.includes(ch), `bad char ${ch}`);
  assert.ok(!/[0O1IL]/.test(msg.code));
  c.close();
});

test('codes are unique among live rooms', async () => {
  const codes = new Set();
  const hosts = [];
  for (let i = 0; i < 40; i++) {
    const h = await host(ctx.url, 2);
    codes.add(h.code);
    hosts.push(h.c);
  }
  assert.equal(codes.size, 40);
  assert.equal(ctx.relay.rooms.size, 40);
  for (const c of hosts) c.close();
});

test('join (case-insensitive) gets ids 2,3 and peer_join for everyone', async () => {
  const h = await host(ctx.url, 4);
  const a = await join(ctx.url, h.code.toLowerCase(), 1);
  assert.deepEqual(a.joined, { t: 'joined', id: 2, code: h.code });
  assert.deepEqual(a.peers, [{ t: 'peer_join', id: 1 }]);
  assert.deepEqual(await h.c.next(), { t: 'peer_join', id: 2 });

  const b = await join(ctx.url, h.code, 2);
  assert.equal(b.joined.id, 3);
  assert.deepEqual(b.peers.map((p) => p.id), [1, 2]);
  assert.deepEqual(await h.c.next(), { t: 'peer_join', id: 3 });
  assert.deepEqual(await a.c.next(), { t: 'peer_join', id: 3 });
});

test('ids are never reused within a room; peer_leave goes to the others', async () => {
  const h = await host(ctx.url, 4);
  const a = await join(ctx.url, h.code, 1);
  await h.c.next();
  const b = await join(ctx.url, h.code, 2);
  await h.c.next(); await a.c.next();
  await a.c.close();
  assert.deepEqual(await h.c.next(), { t: 'peer_leave', id: 2 });
  assert.deepEqual(await b.c.next(), { t: 'peer_leave', id: 2 });
  const d = await join(ctx.url, h.code, 2);
  assert.equal(d.joined.id, 4);
  assert.deepEqual(d.peers.map((p) => p.id), [1, 3]);
});

test('routing: target 0, target > 0, target < 0 and the from field', async () => {
  const h = await host(ctx.url, 4);
  const a = await join(ctx.url, h.code, 1); await h.c.next();
  const b = await join(ctx.url, h.code, 2); await h.c.next(); await a.c.next();

  // 0 = every other member
  a.c.sendData(0, 7, 'all');
  assert.deepEqual(await h.c.next(), { bin: true, from: 2, channel: 7, payload: 'all' });
  assert.deepEqual(await b.c.next(), { bin: true, from: 2, channel: 7, payload: 'all' });
  assert.ok(await a.c.silent(150), 'sender must not get its own frame');

  // > 0 = one member
  h.c.sendData(3, 1, 'only-b');
  assert.deepEqual(await b.c.next(), { bin: true, from: 1, channel: 1, payload: 'only-b' });
  assert.ok(await a.c.silent(150));

  // < 0 = everyone except -target (and the sender)
  b.c.sendData(-1, 2, 'not-host');
  assert.deepEqual(await a.c.next(), { bin: true, from: 3, channel: 2, payload: 'not-host' });
  assert.ok(await h.c.silent(150));
  assert.ok(await b.c.silent(50));

  // unknown target is dropped silently; the sender stays connected
  h.c.sendData(42, 0, 'nobody');
  assert.ok(await a.c.silent(150));
  assert.equal(h.c.closed, null);
});

test('host leaving closes the room for everyone', async () => {
  const h = await host(ctx.url, 4);
  const a = await join(ctx.url, h.code, 1); await h.c.next();
  const b = await join(ctx.url, h.code, 2); await h.c.next(); await a.c.next();
  await h.c.close();
  assert.deepEqual(await a.c.next(), { t: 'closed', reason: 'host_left' });
  assert.deepEqual(await b.c.next(), { t: 'closed', reason: 'host_left' });
  await a.c.closedPromise; await b.c.closedPromise;
  assert.equal(ctx.relay.rooms.size, 0);
  const late = await join(ctx.url, h.code, 0);
  assert.deepEqual(late.joined, { t: 'error', reason: 'no_room' });
});

test('full room, wrong code, wrong version, bad requests', async () => {
  const h = await host(ctx.url, 2);
  await join(ctx.url, h.code, 1); await h.c.next();
  const full = await join(ctx.url, h.code, 0);
  assert.deepEqual(full.joined, { t: 'error', reason: 'full' });
  assert.ok((await full.c.closedPromise).code >= 4000);

  const wrong = await join(ctx.url, 'ZZZZZ', 0);
  assert.deepEqual(wrong.joined, { t: 'error', reason: 'no_room' });
  assert.ok((await wrong.c.closedPromise).code >= 4000);

  const v = await connect(ctx.url);
  v.send({ t: 'host', v: 2, max: 4 });
  assert.deepEqual(await v.next(), { t: 'error', reason: 'version' });
  await v.closedPromise;

  for (const bad of [{ t: 'host', v: 1, max: 9 }, { t: 'host', v: 1, max: 1 }, { t: 'dance' }, { x: 1 }, [1, 2]]) {
    const c = await connect(ctx.url);
    c.send(bad);
    assert.deepEqual(await c.next(), { t: 'error', reason: 'bad_request' }, JSON.stringify(bad));
    assert.ok((await c.closedPromise).code >= 4000);
  }
  const notJson = await connect(ctx.url);
  notJson.ws.send('hello{');
  assert.deepEqual(await notJson.next(), { t: 'error', reason: 'bad_request' });
});

test('host/join twice on one socket is refused', async () => {
  const h = await host(ctx.url, 4);
  h.c.send({ t: 'host', v: 1, max: 4 });
  assert.deepEqual(await h.c.next(), { t: 'error', reason: 'bad_request' });
});

test('ping -> pong', async () => {
  const c = await connect(ctx.url);
  c.send({ t: 'ping' });
  assert.deepEqual(await c.next(), { t: 'pong' });
});

test('no data before host/join', async () => {
  const c = await connect(ctx.url);
  c.sendData(0, 0, 'early');
  assert.deepEqual(await c.next(), { t: 'error', reason: 'bad_request' });
  assert.equal((await c.closedPromise).code, 4000);
});

test('max frame: data over 65536 bytes and control over 1024 bytes are refused', async () => {
  const h = await host(ctx.url, 4);
  const a = await join(ctx.url, h.code, 1); await h.c.next();
  h.c.sendData(0, 0, 'x'.repeat(65536 - 5)); // exactly the limit: delivered
  const ok = await a.c.next();
  assert.equal(ok.payload.length, 65531);
  h.c.sendData(0, 0, 'x'.repeat(65536)); // over the limit
  assert.deepEqual(await h.c.next(), { t: 'error', reason: 'bad_request' });
  await h.c.closedPromise;

  const c = await connect(ctx.url);
  c.send({ t: 'ping', pad: 'y'.repeat(1100) });
  assert.deepEqual(await c.next(), { t: 'error', reason: 'bad_request' });
});

test('/health, / and 404', async () => {
  let r = await fetch(`${ctx.base}/health`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, rooms: 0, version: '1' });
  const h = await host(ctx.url, 2);
  r = await fetch(`${ctx.base}/health`);
  assert.equal((await r.json()).rooms, 1);
  r = await fetch(`${ctx.base}/`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /SLED OR DEAD/);
  r = await fetch(`${ctx.base}/admin`);
  assert.equal(r.status, 404);
  await r.text();
  h.c.close();
});

test('WebSocket on a path other than /ws is refused', async () => {
  await assert.rejects(connect(ctx.url.replace('/ws', '/other')));
});
