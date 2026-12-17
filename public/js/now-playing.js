// What is playing: { title, artist }, or null when unknown.

const clean = (s) => (typeof s === 'string' ? s.trim().slice(0, 200) : '');

/** Validates track info that came from another device. */
export function trackInfo(value) {
  const title = clean(value?.title);
  return title ? { title, artist: clean(value.artist) } : null;
}

const TICK = 2000;
const SLOWEST = 20000;
const MISSES = 3; // readings without a title before saying that it can't be seen
const key = (track) => track.title.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * Follows the title shown in the captured tab. A title counts once it is read twice in a row,
 * and stays while it is out of sight (scrolled away, full screen) until the audio pauses:
 * then the next track may be on, and no name is better than a wrong one.
 * Emits 'change' when `track`, `changing` or `notSeen` changes.
 */
export class TitleWatcher extends EventTarget {
  track = null;
  /**
   * Whether `track` is out of date: 'maybe' while its spot looks different and is being read,
   * 'yes' once another title was read there and waits for the second reading, otherwise 'no'.
   */
  changing = 'no';
  #misses = 0;
  #box = null; // where the title is, and what that spot looked like
  #look = null;
  #pending = null;
  #seenAt = 0;
  #gapAt = 0;
  #wait = TICK;
  #source;

  /**
   * @param {{ frames: { latest(): any, source?: string, close(): void }, reader: { read(frame): Promise, close(): void },
   *   look?: (frame, box) => any, same?: (a, b) => boolean }} deps
   */
  constructor({ frames, reader, look = lookAt, same = sameLook }) {
    super();
    Object.assign(this, { frames, reader, look, same });
  }

  start() {
    const loop = async () => {
      await this.tick().catch((e) => {
        console.warn('reading the title failed', e); // most likely offline
        this.#wait = SLOWEST;
        this.#setMisses(MISSES);
        this.#setChanging('no');
      });
      if (!this.closed) this.timer = setTimeout(loop, this.#wait);
    };
    loop();
  }

  /** The audio went silent: probably a track boundary. */
  gap(now = performance.now()) {
    this.#gapAt = now;
    this.#wait = TICK;
    this.#setMisses(0);
  }

  async tick(now = performance.now()) {
    if (this.frames.source !== this.#source) {
      this.#source = this.frames.source;
      this.#box = this.#pending = null;
      this.changing = 'no';
      this.#set(null);
      this.#setMisses(0);
    }
    const frame = this.frames.latest();
    if (!frame) return;
    try {
      if (this.#box && !this.#pending && this.same(this.look(frame, this.#box), this.#look)) {
        this.#seenAt = now;
        return;
      }
      if (this.track && this.#box && !this.#pending) this.#setChanging('maybe');
      const found = await this.reader.read(frame);
      if (this.closed) return;
      if (!found && this.#pending && !this.#misses) {
        this.#setMisses(1); // one failed reading doesn't undo the title waiting for confirmation
        return;
      }
      if (!found) {
        this.#box = this.#pending = null;
        this.#setChanging('no'); // out of sight
        if (this.#gapAt > this.#seenAt) this.#set(null);
        this.#wait = Math.min(SLOWEST, this.#wait * 1.5); // reading takes a second of CPU
        this.#setMisses(this.#misses + 1);
        return;
      }
      this.#wait = TICK;
      this.#setMisses(0);
      this.#seenAt = now;
      this.#box = found.box;
      this.#look = this.look(frame, found.box);
      const k = key(found);
      if (this.track && k === key(this.track)) {
        this.#pending = null;
        this.#setChanging('no');
      } else if (k === this.#pending) {
        this.#pending = null;
        this.changing = 'no';
        this.#set({ title: found.title, artist: found.artist });
      } else {
        this.#pending = k;
        this.#setChanging(this.track ? 'yes' : 'no');
      }
    } finally {
      frame.close?.();
    }
  }

  /** The title isn't in sight, as opposed to not read yet. */
  get notSeen() {
    return this.#misses >= MISSES;
  }

  #setChanging(changing) {
    if (changing === this.changing) return;
    this.changing = changing;
    this.dispatchEvent(new Event('change'));
  }

  #setMisses(n) {
    const before = this.notSeen;
    this.#misses = n;
    if (this.notSeen !== before) this.dispatchEvent(new Event('change'));
  }

  #set(track) {
    if (track === this.track) return;
    this.track = track;
    this.dispatchEvent(new Event('change'));
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.frames.close();
    this.reader.close();
  }
}

/** Newest picture of a video track. Unlike a <video>, it keeps going in a background tab. */
export class LatestFrame {
  static supported = typeof MediaStreamTrackProcessor !== 'undefined';
  #frame = null;

  constructor(track) {
    this.original = track;
    this.track = track.clone(); // closing must not end the capture
    this.stream = new MediaStreamTrackProcessor({ track: this.track, maxBufferSize: 1 }).readable.getReader();
    this.#pump();
  }

  async #pump() {
    for (;;) {
      const { value, done } = await this.stream.read().catch(() => ({ done: true }));
      if (done) return;
      this.#frame?.close();
      this.#frame = value;
      if (this.closed) return this.close();
    }
  }

  /** Changes when the user picks "Share this tab instead". */
  get source() {
    return this.original.getSettings().deviceId;
  }

  latest() {
    return this.#frame?.clone() ?? null;
  }

  close() {
    this.closed = true;
    this.stream.cancel().catch(() => {});
    this.track.stop();
    this.#frame?.close();
    this.#frame = null;
  }
}

/** TitleReader in a worker of its own (title-worker.js). */
export class RemoteReader {
  #waiting = new Map();
  #id = 0;

  constructor() {
    this.worker = new Worker(new URL('./title-worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = ({ data: { id, track, error } }) => {
      const { resolve, reject } = this.#waiting.get(id);
      this.#waiting.delete(id);
      if (error) reject(new Error(error));
      else resolve(track);
    };
    this.worker.onerror = (e) => {
      for (const { reject } of this.#waiting.values()) reject(new Error(e.message || 'title worker failed'));
      this.#waiting.clear();
    };
  }

  read(frame) {
    const copy = frame.clone();
    return new Promise((resolve, reject) => {
      this.#waiting.set(++this.#id, { resolve, reject });
      this.worker.postMessage({ id: this.#id, frame: copy }, [copy]);
    });
  }

  close() {
    this.worker.terminate();
  }
}

/** A thumbnail of the title's spot, enough to notice that the text changed. */
function lookAt(frame, { x0, y0, x1, y1 }) {
  const canvas = new OffscreenCanvas(Math.max(8, Math.min(400, Math.round((x1 - x0) / 2))), 12);
  const g = canvas.getContext('2d', { willReadFrequently: true });
  g.drawImage(frame, x0, y0, x1 - x0, y1 - y0, 0, 0, canvas.width, canvas.height);
  return g.getImageData(0, 0, canvas.width, canvas.height).data;
}

function sameLook(a, b) {
  if (a.length !== b.length) return false;
  let changed = 0;
  for (let i = 1; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) > 40) changed++;
  return changed < a.length / 4 / 100; // 1 % of the pixels
}
