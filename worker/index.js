// AudioSync on Cloudflare Workers: the same app as server/server.js, for hosting without a
// machine of our own. Static files come from public/ (Workers static assets); signaling runs
// over WebSocket, one Durable Object per room, so every device of a room meets in one place.
// Audio still flows browser-to-browser over WebRTC and never passes through here.
import { DurableObject } from 'cloudflare:workers';
import pkg from '../package.json';

const ROOM_RE = /^[A-Z0-9]{4,12}$/;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_MESSAGE = 64 * 1024;
const MAX_PEERS_PER_ROOM = 64;
const LEAVE_GRACE_MS = 4000; // a reload or a dropped connection keeps its place this long

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });

function iceServers(env) {
  if (env.ICE_SERVERS) {
    try {
      return JSON.parse(env.ICE_SERVERS);
    } catch {
      // fall back to the default
    }
  }
  return [{ urls: 'stun:stun.l.google.com:19302' }];
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/config') {
      // The page may be served through a proxy (auto.hn/as); the WebSocket goes straight here.
      const origin = env.PUBLIC_ORIGIN || url.origin;
      return json({
        version: pkg.version,
        iceServers: iceServers(env),
        lanUrls: [],
        signalingUrl: `${origin.replace(/^http/, 'ws')}/api/rooms/`,
      });
    }
    const m = url.pathname.match(/^\/api\/rooms\/([^/]+)\/ws$/);
    if (m) {
      const room = decodeURIComponent(m[1]).toUpperCase();
      if (!ROOM_RE.test(room)) return json({ error: 'bad-room' }, 400);
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return json({ error: 'websocket-only' }, 426);
      return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(request);
    }
    if (url.pathname.startsWith('/api/')) return json({ error: 'not-found' }, 404);
    return env.ASSETS.fetch(request);
  },
};

/**
 * One room. Peers live in storage, so the room survives the object hibernating between
 * messages; each socket carries { id, conn } so a reconnect can replace the old socket.
 * Messages match server/signaling.js: welcome, peer-joined, peer-left, host-changed, signal, error.
 */
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Keep-alive pings are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
  }

  async #load() {
    return (await this.ctx.storage.get('room')) ?? { hostId: null, peers: {} };
  }

  async #save(room) {
    if (Object.keys(room.peers).length) await this.ctx.storage.put('room', room);
    else await this.ctx.storage.deleteAll();
  }

  #sockets(exceptId) {
    return this.ctx.getWebSockets().filter((ws) => {
      const a = ws.deserializeAttachment();
      return a && !a.closed && a.id !== exceptId;
    });
  }

  #socketOf(room, id) {
    const conn = room.peers[id]?.conn;
    return conn ? this.ctx.getWebSockets(conn)[0] : undefined;
  }

  #broadcast(msg, exceptId) {
    const text = JSON.stringify(msg);
    for (const ws of this.#sockets(exceptId)) {
      try {
        ws.send(text);
      } catch {
        // closing
      }
    }
  }

  async fetch(request) {
    const q = new URL(request.url).searchParams;
    const id = q.get('id') ?? '';
    const secret = q.get('secret') ?? '';
    const role = q.get('role') === 'host' ? 'host' : 'listener';
    const name = (q.get('name') ?? '').slice(0, 40);

    const [client, server] = Object.values(new WebSocketPair());
    const conn = crypto.randomUUID();
    this.ctx.acceptWebSocket(server, [conn]);

    const fail = (code) => {
      server.serializeAttachment({ closed: true });
      server.send(JSON.stringify({ type: 'error', code }));
      server.close(4000, code);
      return new Response(null, { status: 101, webSocket: client });
    };
    if (!ID_RE.test(id) || !ID_RE.test(secret)) return fail('bad-id');

    const room = await this.#load();
    const existing = room.peers[id];
    if (existing && existing.secret !== secret) return fail('id-taken');
    if (role === 'host' && room.hostId && room.hostId !== id) return fail('host-exists');
    if (!existing && Object.keys(room.peers).length >= MAX_PEERS_PER_ROOM) return fail('room-full');

    const old = existing && this.#socketOf(room, id);
    if (old) {
      old.serializeAttachment({ closed: true });
      old.close(4001, 'superseded');
    }
    room.peers[id] = { id, secret, role, name: name || existing?.name || '', conn, leftAt: null };
    if (role === 'host') room.hostId = id;
    else if (room.hostId === id) room.hostId = null;
    await this.#save(room);
    server.serializeAttachment({ id, conn });

    const describe = (p) => ({ id: p.id, role: p.role, name: p.name });
    server.send(
      JSON.stringify({
        type: 'welcome',
        self: id,
        hostId: room.hostId,
        peers: Object.values(room.peers).filter((p) => p.id !== id).map(describe),
      }),
    );
    this.#broadcast({ type: 'peer-joined', peer: describe(room.peers[id]) }, id);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    const from = ws.deserializeAttachment();
    if (!from?.id || from.closed) return;
    if (typeof message !== 'string' || message.length > MAX_MESSAGE) return;
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    if (typeof msg?.to !== 'string') return;
    const room = await this.#load();
    if (room.peers[from.id]?.conn !== from.conn) return; // a newer socket took over this peer
    if (msg.type === 'handover') return this.#handover(room, from.id, msg.to);
    const to = this.#socketOf(room, msg.to);
    if (!to || room.peers[msg.to].leftAt) return; // peer offline: the sender retries on its own
    try {
      to.send(JSON.stringify({ type: 'signal', from: from.id, data: msg.data }));
    } catch {
      // closing
    }
  }

  // The host hands the room to one of its listeners. Both devices then reconnect in their new
  // roles under the same peer ids; everyone is told, so listeners wait for the new host.
  async #handover(room, fromId, toId) {
    const to = room.peers[toId];
    if (room.hostId !== fromId || !to || to.role !== 'listener' || to.leftAt) return;
    room.peers[fromId].role = 'listener';
    to.role = 'host';
    room.hostId = toId;
    await this.#save(room);
    this.#broadcast({ type: 'host-changed', hostId: toId, from: fromId });
  }

  async webSocketClose(ws) {
    await this.#gone(ws);
  }

  async webSocketError(ws) {
    await this.#gone(ws);
  }

  async #gone(ws) {
    const a = ws.deserializeAttachment();
    if (!a?.id || a.closed) return;
    ws.serializeAttachment({ ...a, closed: true });
    const room = await this.#load();
    const peer = room.peers[a.id];
    if (!peer || peer.conn !== a.conn) return; // superseded by a reconnect
    peer.leftAt = Date.now();
    await this.#save(room);
    const alarm = await this.ctx.storage.getAlarm();
    if (!alarm) await this.ctx.storage.setAlarm(peer.leftAt + LEAVE_GRACE_MS);
  }

  // Peers that stayed away past the grace period leave the room for good.
  async alarm() {
    const room = await this.#load();
    const now = Date.now();
    let next = null;
    for (const peer of Object.values(room.peers)) {
      if (!peer.leftAt) continue;
      const due = peer.leftAt + LEAVE_GRACE_MS;
      if (due > now) {
        next = Math.min(next ?? due, due);
        continue;
      }
      delete room.peers[peer.id];
      if (room.hostId === peer.id) room.hostId = null;
      this.#broadcast({ type: 'peer-left', id: peer.id, role: peer.role });
    }
    await this.#save(room);
    if (next) await this.ctx.storage.setAlarm(next);
  }
}
