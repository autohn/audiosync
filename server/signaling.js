// Room-based signaling over Server-Sent Events (server → client) and POST (client → server).
// The server only relays WebRTC offers/answers/ICE candidates; audio never touches it.

const ROOM_RE = /^[A-Z0-9]{4,12}$/;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_BODY = 64 * 1024;
const MAX_PEERS_PER_ROOM = 64;

export class SignalingHub {
  constructor({ leaveGraceMs = 4000, heartbeatMs = 15000 } = {}) {
    /** @type {Map<string, { hostId: string | null, peers: Map<string, any> }>} */
    this.rooms = new Map();
    this.leaveGraceMs = leaveGraceMs;
    this.heartbeat = setInterval(() => this.#ping(), heartbeatMs);
    this.heartbeat.unref?.();
  }

  close() {
    clearInterval(this.heartbeat);
    for (const room of this.rooms.values()) {
      for (const peer of room.peers.values()) {
        clearTimeout(peer.leaveTimer);
        peer.res?.end();
      }
    }
    this.rooms.clear();
  }

  /** Returns true when the request was an /api/rooms request and has been answered. */
  handle(req, res, url) {
    const m = url.pathname.match(/^\/api\/rooms\/([^/]+)\/(events|signal|handover)$/);
    if (!m) return false;
    const room = decodeURIComponent(m[1]).toUpperCase();
    if (!ROOM_RE.test(room)) {
      json(res, 400, { error: 'bad-room' });
      return true;
    }
    if (m[2] === 'events' && req.method === 'GET') this.#events(req, res, url, room);
    else if (m[2] === 'signal' && req.method === 'POST') this.#signal(req, res, room);
    else if (m[2] === 'handover' && req.method === 'POST') this.#handover(req, res, room);
    else json(res, 405, { error: 'method' });
    return true;
  }

  #events(req, res, url, roomId) {
    const q = url.searchParams;
    const id = q.get('id') ?? '';
    const secret = q.get('secret') ?? '';
    const role = q.get('role') === 'host' ? 'host' : 'listener';
    const name = (q.get('name') ?? '').slice(0, 40);
    if (!ID_RE.test(id) || !ID_RE.test(secret)) {
      json(res, 400, { error: 'bad-id' });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    req.socket.setNoDelay?.(true);

    let room = this.rooms.get(roomId);
    if (!room) {
      room = { hostId: null, peers: new Map() };
      this.rooms.set(roomId, room);
    }

    const existing = room.peers.get(id);
    const fail = (code) => {
      send(res, { type: 'error', code });
      res.end();
      if (room.peers.size === 0) this.rooms.delete(roomId);
    };
    if (existing && existing.secret !== secret) return fail('id-taken');
    if (role === 'host' && room.hostId && room.hostId !== id) return fail('host-exists');
    if (!existing && room.peers.size >= MAX_PEERS_PER_ROOM) return fail('room-full');

    let peer = existing;
    if (peer) {
      clearTimeout(peer.leaveTimer);
      peer.leaveTimer = null;
      if (peer.res && peer.res !== res) peer.res.end();
      peer.res = res;
      peer.name = name || peer.name;
      peer.role = role; // after a handover a device comes back in its new role
    } else {
      peer = { id, secret, role, name, res, leaveTimer: null };
      room.peers.set(id, peer);
    }
    if (role === 'host') room.hostId = id;
    else if (room.hostId === id) room.hostId = null;

    send(res, {
      type: 'welcome',
      self: id,
      hostId: room.hostId,
      peers: [...room.peers.values()].filter((p) => p.id !== id).map(describe),
    });
    this.#broadcast(room, { type: 'peer-joined', peer: describe(peer) }, id);

    req.on('close', () => {
      if (peer.res !== res) return; // superseded by a reconnect
      peer.res = null;
      peer.leaveTimer = setTimeout(() => {
        if (room.peers.get(id) !== peer || peer.res) return;
        room.peers.delete(id);
        if (room.hostId === id) room.hostId = null;
        this.#broadcast(room, { type: 'peer-left', id, role: peer.role });
        if (room.peers.size === 0) this.rooms.delete(roomId);
      }, this.leaveGraceMs);
    });
  }

  #signal(req, res, roomId) {
    readJson(req, (err, body) => {
      if (err) return json(res, 400, { error: err });
      const room = this.rooms.get(roomId);
      const from = room?.peers.get(body.id);
      if (!from || from.secret !== body.secret) return json(res, 403, { error: 'unknown-peer' });
      const to = room.peers.get(body.to);
      if (!to?.res) return json(res, 404, { error: 'peer-offline' });
      send(to.res, { type: 'signal', from: from.id, data: body.data });
      json(res, 200, { ok: true });
    });
  }

  // The host hands the room to one of its listeners. Both devices then reconnect in their new
  // roles under the same peer ids; everyone is told, so listeners wait for the new host.
  #handover(req, res, roomId) {
    readJson(req, (err, body) => {
      if (err) return json(res, 400, { error: err });
      const room = this.rooms.get(roomId);
      const from = room?.peers.get(body.id);
      if (!from || from.secret !== body.secret) return json(res, 403, { error: 'unknown-peer' });
      if (room.hostId !== from.id) return json(res, 403, { error: 'not-host' });
      const to = room.peers.get(body.to);
      if (!to?.res || to.role !== 'listener') return json(res, 404, { error: 'peer-offline' });
      from.role = 'listener';
      to.role = 'host';
      room.hostId = to.id;
      this.#broadcast(room, { type: 'host-changed', hostId: to.id, from: from.id });
      json(res, 200, { ok: true });
    });
  }

  #broadcast(room, msg, exceptId) {
    for (const p of room.peers.values()) if (p.id !== exceptId && p.res) send(p.res, msg);
  }

  #ping() {
    for (const room of this.rooms.values()) for (const p of room.peers.values()) p.res?.write(': ping\n\n');
  }
}

const describe = (p) => ({ id: p.id, role: p.role, name: p.name });

function send(res, msg) {
  res.write(`data: ${JSON.stringify(msg)}\n\n`);
}

export function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readJson(req, cb) {
  let size = 0;
  const chunks = [];
  let done = false;
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_BODY && !done) {
      done = true;
      cb('too-large');
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on('end', () => {
    if (done) return;
    done = true;
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!body || typeof body !== 'object') throw new Error();
      cb(null, body);
    } catch {
      cb('bad-json');
    }
  });
}
