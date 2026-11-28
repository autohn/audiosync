// Signaling client: Server-Sent Events in, POST out. Relays only WebRTC setup messages.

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
 * Events: 'welcome' {self, hostId, peers}, 'peer-joined' {peer}, 'peer-left' {id, role},
 * 'signal' {from, data}, 'fatal' {code}, 'connection' (online: boolean).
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

  connect() {
    const q = new URLSearchParams({ id: this.id, secret: this.secret, role: this.role, name: this.name ?? '' });
    this.es = new EventSource(`/api/rooms/${encodeURIComponent(this.room)}/events?${q}`);
    this.es.onmessage = (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (msg.type === 'error') {
        this.close();
        this.dispatchEvent(new CustomEvent('fatal', { detail: { code: msg.code } }));
        return;
      }
      if (msg.type === 'welcome') this.#setOnline(true);
      this.dispatchEvent(new CustomEvent(msg.type, { detail: msg }));
    };
    this.es.onerror = () => this.#setOnline(false); // EventSource reconnects by itself
  }

  #setOnline(v) {
    if (this.online === v) return;
    this.online = v;
    this.dispatchEvent(new CustomEvent('connection', { detail: v }));
  }

  /** Send in order: an answer must not overtake the ICE candidates that follow it. */
  send(to, data) {
    const body = JSON.stringify({ id: this.id, secret: this.secret, to, data });
    this.queue = this.queue.then(() =>
      fetch(`/api/rooms/${encodeURIComponent(this.room)}/signal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      }).catch(() => {}),
    );
    return this.queue;
  }

  close() {
    this.es?.close();
    this.es = null;
    this.#setOnline(false);
  }
}

export function newRoomCode() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no look-alikes (0/O, 1/I/L)
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}
