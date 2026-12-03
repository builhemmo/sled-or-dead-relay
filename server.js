'use strict';
// SLED OR DEAD! internet relay server.
// One WebSocket per game client on /ws. Text frames = JSON control, binary frames = game data.
// The relay only forwards bytes between members of a room; it never inspects the game payload,
// stores nothing on disk and logs only counts and events (no IP addresses, no payloads).
// Protocol: see PROTOCOL.md.

const http = require('node:http');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PROTOCOL_VERSION = 1;

// ---- Limits (every value can be overridden through an environment variable of the same name) ----
function envInt(name, fallback) {
  const v = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}
function defaults() {
  return {
    MAX_FRAME: envInt('RELAY_MAX_FRAME', 65536),            // max binary frame (bytes, incl. 5-byte header)
    MAX_CONTROL: envInt('RELAY_MAX_CONTROL', 1024),         // max JSON control frame (bytes)
    HARD_MAX_PAYLOAD: envInt('RELAY_HARD_MAX_PAYLOAD', 262144), // ws library closes with 1009 above this
    RATE_FRAMES: envInt('RELAY_RATE_FRAMES', 300),          // frames per second per socket (refill)
    RATE_BURST: envInt('RELAY_RATE_BURST', 600),            // frame bucket size
    RATE_BYTES: envInt('RELAY_RATE_BYTES', 1048576),        // bytes per second per socket (refill)
    RATE_BYTES_BURST: envInt('RELAY_RATE_BYTES_BURST', 2097152), // byte bucket size
    MAX_MEMBERS: 8,                                         // hard cap per room (incl. host)
    MAX_ROOMS: envInt('RELAY_MAX_ROOMS', 300),              // live rooms -> server_full
    MAX_CONNECTIONS: envInt('RELAY_MAX_CONNECTIONS', 2400), // open sockets -> server_full
    MAX_ATTEMPTS: 4,                                        // host/join attempts per socket
    IDLE_ROOM_MS: envInt('RELAY_IDLE_ROOM_MS', 600000),     // host-only room without traffic is closed
    LOBBY_TIMEOUT_MS: envInt('RELAY_LOBBY_TIMEOUT_MS', 60000), // socket must host/join within this time
    HEARTBEAT_MS: envInt('RELAY_HEARTBEAT_MS', 20000),      // WebSocket ping interval
    DEAD_MS: envInt('RELAY_DEAD_MS', 45000),                // no pong for this long -> terminate
    MAX_BUFFERED: envInt('RELAY_MAX_BUFFERED', 4194304),    // a receiver this far behind is dropped
  };
}

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 5;
const CLOSE_CODES = {
  bad_request: 4000, version: 4001, no_room: 4002, full: 4003,
  rate: 4004, server_full: 4005, closed: 4006,
};

function log(event, extra) {
  const parts = [new Date().toISOString(), event];
  if (extra) for (const [k, v] of Object.entries(extra)) parts.push(`${k}=${v}`);
  if (process.env.RELAY_QUIET !== '1') console.log(parts.join(' '));
}

function createRelay(overrides = {}) {
  const L = { ...defaults(), ...overrides };
  const rooms = new Map(); // code -> { code, max, nextId, members: Map<id, client>, lastActivity }
  const clients = new Set();

  const httpServer = http.createServer((req, res) => {
    const path = (req.url || '/').split('?')[0];
    if ((req.method === 'GET' || req.method === 'HEAD') && path === '/health') {
      const body = JSON.stringify({ ok: true, rooms: rooms.size, version: String(PROTOCOL_VERSION) });
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && path === '/') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(req.method === 'HEAD' ? undefined : 'SLED OR DEAD! relay server. Game clients connect to /ws.\n');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found\n');
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: L.HARD_MAX_PAYLOAD,
    perMessageDeflate: false,
    clientTracking: false,
  });

  httpServer.on('upgrade', (req, socket, head) => {
    const path = (req.url || '/').split('?')[0];
    if (path !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws));
  });

  function sendJson(client, obj) {
    if (client.ws.readyState === WebSocket.OPEN) client.ws.send(JSON.stringify(obj));
  }

  // Sends {"t":"error"} and closes. The client is detached from its room first.
  function fail(client, reason) {
    if (client.closing) return;
    sendJson(client, { t: 'error', reason });
    closeClient(client, CLOSE_CODES[reason] || 4000, reason);
  }

  function closeClient(client, code, reason) {
    if (client.closing) return;
    client.closing = true;
    leaveRoom(client);
    try { client.ws.close(code, reason); } catch { client.ws.terminate(); }
    // Do not wait forever for the peer's close frame.
    setTimeout(() => client.ws.terminate(), 5000).unref();
  }

  function newCode() {
    for (let i = 0; i < 1000; i++) {
      let code = '';
      for (let j = 0; j < CODE_LENGTH; j++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
      if (!rooms.has(code)) return code;
    }
    return null;
  }

  function closeRoom(room, reason) {
    rooms.delete(room.code);
    for (const member of room.members.values()) {
      member.room = null;
      member.id = 0;
      sendJson(member, { t: 'closed', reason });
      closeClient(member, CLOSE_CODES.closed, reason);
    }
    room.members.clear();
    log('room_closed', { reason, rooms: rooms.size });
  }

  function leaveRoom(client) {
    const room = client.room;
    if (!room) return;
    client.room = null;
    if (client.id === 1) {
      room.members.delete(1);
      closeRoom(room, 'host_left');
    } else {
      room.members.delete(client.id);
      room.lastActivity = Date.now();
      for (const m of room.members.values()) sendJson(m, { t: 'peer_leave', id: client.id });
      log('peer_left', { members: room.members.size });
    }
    client.id = 0;
  }

  function takeTokens(client, bytes) {
    const now = Date.now();
    const dt = (now - client.lastRefill) / 1000;
    client.lastRefill = now;
    client.frameTokens = Math.min(L.RATE_BURST, client.frameTokens + dt * L.RATE_FRAMES);
    client.byteTokens = Math.min(L.RATE_BYTES_BURST, client.byteTokens + dt * L.RATE_BYTES);
    client.frameTokens -= 1;
    client.byteTokens -= bytes;
    return client.frameTokens >= 0 && client.byteTokens >= 0;
  }

  function onConnection(ws) {
    const client = {
      ws, room: null, id: 0, closing: false, attempts: 0,
      frameTokens: L.RATE_BURST, byteTokens: L.RATE_BYTES_BURST, lastRefill: Date.now(),
      lastPong: Date.now(), connectedAt: Date.now(),
    };
    clients.add(client);
    ws.on('pong', () => { client.lastPong = Date.now(); });
    ws.on('error', () => {}); // a close event always follows
    ws.on('close', () => {
      clients.delete(client);
      client.closing = true;
      leaveRoom(client);
    });
    if (clients.size > L.MAX_CONNECTIONS) { fail(client, 'server_full'); return; }
    ws.on('message', (data, isBinary) => onMessage(client, data, isBinary));
  }

  function onMessage(client, data, isBinary) {
    if (client.closing) return;
    const size = data.length;
    if (!takeTokens(client, size)) { log('rate_limited'); fail(client, 'rate'); return; }
    if (isBinary) onData(client, data);
    else onControl(client, data);
  }

  function onControl(client, data) {
    if (data.length > L.MAX_CONTROL) { fail(client, 'bad_request'); return; }
    let msg;
    try { msg = JSON.parse(data.toString('utf8')); } catch { fail(client, 'bad_request'); return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.t !== 'string') {
      fail(client, 'bad_request');
      return;
    }
    if (client.room) client.room.lastActivity = Date.now();
    switch (msg.t) {
      case 'ping': sendJson(client, { t: 'pong' }); return;
      case 'host': onHost(client, msg); return;
      case 'join': onJoin(client, msg); return;
      default: fail(client, 'bad_request');
    }
  }

  function preJoinChecks(client, msg) {
    client.attempts += 1;
    if (client.attempts > L.MAX_ATTEMPTS) { fail(client, 'rate'); return false; }
    if (client.room) { fail(client, 'bad_request'); return false; }
    if (msg.v !== PROTOCOL_VERSION) { fail(client, 'version'); return false; }
    return true;
  }

  function onHost(client, msg) {
    if (!preJoinChecks(client, msg)) return;
    const max = msg.max;
    if (!Number.isInteger(max) || max < 2 || max > L.MAX_MEMBERS) { fail(client, 'bad_request'); return; }
    if (rooms.size >= L.MAX_ROOMS) { fail(client, 'server_full'); return; }
    const code = newCode();
    if (!code) { fail(client, 'server_full'); return; }
    const room = { code, max, nextId: 2, members: new Map(), lastActivity: Date.now() };
    rooms.set(code, room);
    client.room = room;
    client.id = 1;
    room.members.set(1, client);
    sendJson(client, { t: 'hosted', code, id: 1 });
    log('room_opened', { rooms: rooms.size, max });
  }

  function onJoin(client, msg) {
    if (!preJoinChecks(client, msg)) return;
    if (typeof msg.code !== 'string' || msg.code.length > 16) { fail(client, 'bad_request'); return; }
    const room = rooms.get(msg.code.trim().toUpperCase());
    if (!room) { fail(client, 'no_room'); return; }
    if (room.members.size >= room.max) { fail(client, 'full'); return; }
    const id = room.nextId++;
    const existing = [...room.members.keys()].sort((a, b) => a - b);
    client.room = room;
    client.id = id;
    room.lastActivity = Date.now();
    sendJson(client, { t: 'joined', id, code: room.code });
    for (const m of existing) sendJson(client, { t: 'peer_join', id: m });
    for (const m of room.members.values()) sendJson(m, { t: 'peer_join', id });
    room.members.set(id, client);
    log('peer_joined', { members: room.members.size });
  }

  function onData(client, data) {
    const room = client.room;
    if (!room) { fail(client, 'bad_request'); return; }
    if (data.length < 5 || data.length > L.MAX_FRAME) { fail(client, 'bad_request'); return; }
    room.lastActivity = Date.now();
    const target = data.readInt32LE(0);
    const out = Buffer.from(data); // copy, then replace the target with the sender id
    out.writeInt32LE(client.id, 0);
    if (target > 0) {
      const m = room.members.get(target);
      if (m && m !== client) deliver(m, out);
      return;
    }
    const except = target < 0 ? -target : 0;
    for (const [id, m] of room.members) {
      if (m === client || id === except) continue;
      deliver(m, out);
    }
  }

  function deliver(member, buf) {
    if (member.closing || member.ws.readyState !== WebSocket.OPEN) return;
    if (member.ws.bufferedAmount > L.MAX_BUFFERED) {
      log('slow_receiver_dropped');
      closeClient(member, 1013, 'too_slow');
      return;
    }
    member.ws.send(buf, { binary: true });
  }

  // Heartbeat: WebSocket ping every HEARTBEAT_MS; no pong within DEAD_MS -> terminate.
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const c of clients) {
      if (now - c.lastPong > L.DEAD_MS) { c.ws.terminate(); continue; }
      if (c.ws.readyState === WebSocket.OPEN) { try { c.ws.ping(); } catch { /* closed */ } }
    }
  }, L.HEARTBEAT_MS);
  heartbeat.unref();

  // Sweeper: host-only rooms without traffic, and sockets that never hosted or joined.
  const sweepMs = Math.max(50, Math.min(30000, Math.floor(Math.min(L.IDLE_ROOM_MS, L.LOBBY_TIMEOUT_MS) / 4)));
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const room of [...rooms.values()]) {
      if (room.members.size <= 1 && now - room.lastActivity > L.IDLE_ROOM_MS) closeRoom(room, 'idle');
    }
    for (const c of clients) {
      if (!c.room && !c.closing && now - c.connectedAt > L.LOBBY_TIMEOUT_MS) fail(c, 'bad_request');
    }
  }, sweepMs);
  sweeper.unref();

  function listen(port, host = '0.0.0.0') {
    return new Promise((resolve) => httpServer.listen(port, host, () => resolve(httpServer.address().port)));
  }

  // Graceful shutdown: tell every client {"t":"closed","reason":"server_restart"} and close.
  function shutdown() {
    clearInterval(heartbeat);
    clearInterval(sweeper);
    for (const c of clients) {
      sendJson(c, { t: 'closed', reason: 'server_restart' });
      c.room = null;
      closeClient(c, CLOSE_CODES.closed, 'server_restart');
    }
    rooms.clear();
    return new Promise((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeAllConnections?.();
      setTimeout(() => { for (const c of clients) c.ws.terminate(); resolve(); }, 1500).unref();
    });
  }

  return { listen, shutdown, httpServer, rooms, clients, limits: L };
}

module.exports = { createRelay, PROTOCOL_VERSION, CODE_ALPHABET, CLOSE_CODES };

if (require.main === module) {
  const relay = createRelay();
  const port = Number.parseInt(process.env.PORT ?? '', 10) || 10000;
  relay.listen(port, '0.0.0.0').then((p) => log('listening', { port: p }));
  let stopping = false;
  const stop = (sig) => {
    if (stopping) return;
    stopping = true;
    log('shutdown', { signal: sig, rooms: relay.rooms.size, sockets: relay.clients.size });
    relay.shutdown().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}
