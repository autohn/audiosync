// Signaling client. Relays only WebRTC setup messages, over one of two transports:
// - WebSocket, when /api/config names a signalingUrl (the Cloudflare Worker, worker/index.js);
// - Server-Sent Events in, POST out otherwise (the Node server, server/signaling.js).
// Paths are relative, so the app also works under a prefix such as auto.hn/as/.

let signalingUrl = null;

/** Called with /api/config before any session starts. */
export function configureSignaling(config) {
  signalingUrl = typeof config?.signalingUrl === 'string' ? config.signalingUrl : null;
}

function randomId(len = 20) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

/** Stable identity per tab and room, so a page reload or SSE reconnect keeps the same peer id. */
function identity(room, role) {
  const key = `audiosync:id:${role}:${room}`;
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (saved?.id && saved?.secret) return saved;
  } catch {
    // ignore
  }
  const fresh = { id: randomId(), secret: randomId(24) };
  try {
    sessionStorage.setItem(key, JSON.stringify(fresh));
  } catch {
    // private mode: identity lasts for this page only
  }
  return fresh;
}

export function forgetIdentity(room, role) {
  try {
    sessionStorage.removeItem(`audiosync:id:${role}:${room}`);
  } catch {
    // ignore
  }
}

/**
 * After a handover the device comes back in its new role under the same peer id: the server
 * already counts that id as the new host (or as a listener).
 */
export function moveIdentity(room, from, to) {
  try {
    const saved = sessionStorage.getItem(`audiosync:id:${from}:${room}`);
    if (saved) sessionStorage.setItem(`audiosync:id:${to}:${room}`, saved);
    sessionStorage.removeItem(`audiosync:id:${from}:${room}`);
  } catch {
    // ignore
  }
}

/**
 * Events: 'welcome' {self, hostId, peers}, 'peer-joined' {peer}, 'peer-left' {id, role},
 * 'host-changed' {hostId, from}, 'signal' {from, data}, 'fatal' {code}, 'connection' (online: boolean).
 */
export class Signaling extends EventTarget {
  constructor({ room, role, name }) {
    super();
    this.room = room;
    this.role = role;
    this.name = name;
    const { id, secret } = identity(room, role);
    this.id = id;
    this.secret = secret;
    this.queue = Promise.resolve();
    this.online = false;
  }

  #query() {
    return new URLSearchParams({ id: this.id, secret: this.secret, role: this.role, name: this.name ?? '' });
  }

  #receive(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.type === 'pong') return;
    if (msg.type === 'error') {
      this.close();
      this.dispatchEvent(new CustomEvent('fatal', { detail: { code: msg.code } }));
      return;
    }
    if (msg.type === 'welcome') this.#setOnline(true);
    this.dispatchEvent(new CustomEvent(msg.type, { detail: msg }));
  }

  connect() {
    this.closed = false;
    if (signalingUrl) return this.#connectSocket();
    this.es = new EventSource(`api/rooms/${encodeURIComponent(this.room)}/events?${this.#query()}`);
    this.es.onmessage = (e) => this.#receive(e.data);
    this.es.onerror = () => this.#setOnline(false); // EventSource reconnects by itself
  }

  // Unlike EventSource, a WebSocket does not come back by itself: reconnect with backoff.
  #connectSocket(attempt = 0) {
    const ws = new WebSocket(`${signalingUrl}${encodeURIComponent(this.room)}/ws?${this.#query()}`);
    this.ws = ws;
    let ping = null;
    ws.onopen = () => {
      attempt = 0;
      ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('{"type":"ping"}'), 25000);
    };
    ws.onmessage = (e) => this.#receive(e.data);
    ws.onclose = () => {
      clearInterval(ping);
      if (this.ws !== ws) return;
      this.#setOnline(false);
      if (this.closed) return;
      const delay = Math.min(10000, 1000 * 2 ** attempt) * (0.75 + Math.random() / 2);
      this.retry = setTimeout(() => this.#connectSocket(attempt + 1), delay);
    };
  }

  #setOnline(v) {
    if (this.online === v) return;
    this.online = v;
    this.dispatchEvent(new CustomEvent('connection', { detail: v }));
  }

  /** Send in order: an answer must not overtake the ICE candidates that follow it. */
  send(to, data) {
    if (signalingUrl) {
      // Sent in order over the one socket; while it is down the message is dropped, as a POST
      // to an offline peer would be, and the WebRTC side asks again.
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ to, data }));
      return Promise.resolve();
    }
    const body = JSON.stringify({ id: this.id, secret: this.secret, to, data });
    this.queue = this.queue.then(() =>
      fetch(`api/rooms/${encodeURIComponent(this.room)}/signal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      }).catch(() => {}),
    );
    return this.queue;
  }

  /** Host only: make listener `to` the host. Everyone, this device too, then gets 'host-changed'. */
  handover(to) {
    if (signalingUrl) {
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'handover', to }));
      return;
    }
    fetch(`api/rooms/${encodeURIComponent(this.room)}/handover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: this.id, secret: this.secret, to }),
    }).catch(() => {});
  }

  close() {
    this.closed = true;
    clearTimeout(this.retry);
    this.es?.close();
    this.es = null;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.#setOnline(false);
  }
}

export function newRoomCode() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no look-alikes (0/O, 1/I/L)
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}
