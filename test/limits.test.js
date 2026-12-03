'use strict';
// Limits that need their own small settings (rate, room cap, idle expiry through env, attempts).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startRelay, connect, host, join } = require('./helpers.js');

test('rate limit: a frame flood gets "rate" and is closed', async () => {
  const ctx = await startRelay({ RATE_FRAMES: 50, RATE_BURST: 100 });
  try {
    const h = await host(ctx.url, 4);
    const a = await join(ctx.url, h.code, 1); await h.c.next();
    for (let i = 0; i < 400; i++) a.c.sendData(1, 0, 'spam');
    let msg;
    do { msg = await h.c.next(); } while (msg && msg.bin);
    // the host sees peer_leave once the flooder is cut off
    assert.deepEqual(msg, { t: 'peer_leave', id: 2 });
    const left = [];
    for (let m = await a.c.next(); m; m = await a.c.next()) left.push(m);
    assert.deepEqual(left.at(-1), { t: 'error', reason: 'rate' });
    assert.equal(a.c.closed.code, 4004);
  } finally { await ctx.relay.shutdown(); }
});

test('rate limit: bytes per second cap', async () => {
  const ctx = await startRelay({ RATE_BYTES: 100000, RATE_BYTES_BURST: 200000 });
  try {
    const h = await host(ctx.url, 4);
    for (let i = 0; i < 10; i++) h.c.sendData(0, 0, 'z'.repeat(60000));
    let msg;
    do { msg = await h.c.next(); } while (msg && msg.bin);
    assert.deepEqual(msg, { t: 'error', reason: 'rate' });
    assert.equal((await h.c.closedPromise).code, 4004);
  } finally { await ctx.relay.shutdown(); }
});

test('normal game traffic (60 frames/s for 1 s) is not limited', async () => {
  const ctx = await startRelay();
  try {
    const h = await host(ctx.url, 4);
    const a = await join(ctx.url, h.code, 1); await h.c.next();
    for (let i = 0; i < 60; i++) {
      a.c.sendData(0, 1, `state${i}`);
      await new Promise((r) => setTimeout(r, 16));
    }
    for (let i = 0; i < 60; i++) assert.equal((await h.c.next()).payload, `state${i}`);
    assert.equal(a.c.closed, null);
  } finally { await ctx.relay.shutdown(); }
});

test('max live rooms -> server_full', async () => {
  const ctx = await startRelay({ MAX_ROOMS: 3 });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await host(ctx.url, 2)).msg.t, 'hosted');
    const over = await host(ctx.url, 2);
    assert.deepEqual(over.msg, { t: 'error', reason: 'server_full' });
    assert.equal((await over.c.closedPromise).code, 4005);
  } finally { await ctx.relay.shutdown(); }
});

test('max 8 members per room', async () => {
  const ctx = await startRelay();
  try {
    const h = await host(ctx.url, 8);
    for (let i = 1; i < 8; i++) {
      const j = await join(ctx.url, h.code, i);
      assert.equal(j.joined.id, i + 1);
    }
    const ninth = await join(ctx.url, h.code, 0);
    assert.deepEqual(ninth.joined, { t: 'error', reason: 'full' });
  } finally { await ctx.relay.shutdown(); }
});

test('idle host-only room expires (RELAY_IDLE_ROOM_MS from env)', async () => {
  process.env.RELAY_IDLE_ROOM_MS = '300';
  const ctx = await startRelay();
  delete process.env.RELAY_IDLE_ROOM_MS;
  try {
    assert.equal(ctx.relay.limits.IDLE_ROOM_MS, 300);
    const lonely = await host(ctx.url, 4);
    const busy = await host(ctx.url, 4);
    await join(ctx.url, busy.code, 1); // a room with a guest does not expire
    assert.deepEqual(await lonely.c.next(1500), { t: 'closed', reason: 'idle' });
    assert.equal((await lonely.c.closedPromise).code, 4006);
    assert.equal(ctx.relay.rooms.size, 1);
    assert.ok(ctx.relay.rooms.has(busy.code));
  } finally { await ctx.relay.shutdown(); }
});

test('socket that never hosts or joins is closed after the lobby timeout', async () => {
  const ctx = await startRelay({ LOBBY_TIMEOUT_MS: 200 });
  try {
    const c = await connect(ctx.url);
    assert.deepEqual(await c.next(1500), { t: 'error', reason: 'bad_request' });
  } finally { await ctx.relay.shutdown(); }
});

test('graceful shutdown sends closed/server_restart', async () => {
  const ctx = await startRelay();
  const h = await host(ctx.url, 4);
  await ctx.relay.shutdown();
  assert.deepEqual(await h.c.next(), { t: 'closed', reason: 'server_restart' });
  assert.equal((await h.c.closedPromise).code, 4006);
});

test('dead socket (no pong) is terminated by the heartbeat', async () => {
  const ctx = await startRelay({ HEARTBEAT_MS: 50, DEAD_MS: 200 });
  try {
    const c = await connect(ctx.url, { autoPong: false }); // never answers pings
    c.send({ t: 'host', v: 1, max: 2 });
    await c.next();
    const closed = await Promise.race([c.closedPromise, new Promise((r) => setTimeout(() => r(null), 2000))]);
    assert.ok(closed, 'socket should be terminated');
    for (let i = 0; i < 50 && ctx.relay.rooms.size > 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(ctx.relay.rooms.size, 0);
  } finally { await ctx.relay.shutdown(); }
});
