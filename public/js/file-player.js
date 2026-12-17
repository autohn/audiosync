// The host's own audio files, played one after another through a single <audio> element.
// Capture feeds that element's sound to the stream (see capture.js), so it isn't heard
// directly: this device plays it through the shared delay like every other one.

const baseName = (name) => name.replace(/\.[a-z0-9]{2,5}$/i, '') || name;

/** Emits 'change' when the list, the current file or play/pause changes, 'time' as it plays. */
export class FilePlayer extends EventTarget {
  #createAudio;
  #url = null;
  #live = false; // the stream takes sound: until then nothing may play, it would be lost

  constructor({ createAudio = () => new Audio() } = {}) {
    super();
    this.#createAudio = createAudio;
    /** @type {{ file: Blob, name: string, failed: boolean }[]} */
    this.files = [];
    this.index = -1;
    this.playing = false; // what the host asked for; sound starts once the stream is ready
    this.position = 0;
    this.duration = 0; // known once the file has been opened
    this.element = null;
  }

  get current() {
    return this.files[this.index] ?? null;
  }

  add(files) {
    for (const file of files) this.files.push({ file, name: baseName(file.name), failed: false });
    if (this.index < 0 && this.files.length) this.#select(0);
    this.#changed();
  }

  remove(i) {
    if (!this.files[i]) return;
    this.files.splice(i, 1);
    if (i < this.index) this.index--;
    else if (i === this.index) {
      if (!this.files[i]) this.playing = false; // it was the last one: nothing follows
      this.#select(Math.min(i, this.files.length - 1));
      this.#apply();
    }
    this.#changed();
  }

  /**
   * A fresh element for a new capture: one can be wired into Web Audio only once.
   * Call from a click: iOS lets an element play later only if it was started by a tap.
   */
  open() {
    this.close();
    const el = this.#createAudio();
    this.element = el;
    el.preload = 'auto';
    const on = (type, fn) => el.addEventListener(type, () => this.element === el && fn());
    on('timeupdate', () => {
      this.position = el.currentTime;
      this.dispatchEvent(new Event('time'));
    });
    on('durationchange', () => {
      if (!Number.isFinite(el.duration)) return;
      this.duration = el.duration;
      this.dispatchEvent(new Event('time'));
    });
    on('ended', () => this.#advance());
    on('error', () => {
      if (!this.current || !this.#url) return;
      this.current.failed = true;
      this.#advance();
    });
    // Paused by the system (a call, headphones unplugged), not by us.
    on('pause', () => {
      if (!this.#live || !this.playing || !el.paused || el.ended || el.error) return;
      this.playing = false;
      this.#changed();
    });
    this.#load(this.position);
    el.play()?.catch(() => {});
    el.pause();
    return el;
  }

  /** The stream takes sound now. */
  start() {
    this.#live = true;
    this.#apply();
  }

  /** The stream is gone. Remembers the place for the next open(). */
  close() {
    const el = this.element;
    this.#live = false;
    this.element = null;
    if (el) {
      el.pause();
      el.removeAttribute('src');
      el.load();
    }
    this.#revoke();
  }

  /** Plays file `i`, or goes on with the current one. */
  play(i = this.index) {
    if (!this.files[i]) return;
    if (i !== this.index || this.files[i].failed) {
      this.files[i].failed = false;
      this.#select(i);
    }
    this.playing = true;
    this.#apply();
    this.#changed();
  }

  pause() {
    this.playing = false;
    this.#apply();
    this.#changed();
  }

  next() {
    if (this.files[this.index + 1]) this.#goTo(this.index + 1);
  }

  /** Back to the start of the file, or to the previous one when already there. */
  previous() {
    if (this.position > 3 || this.index < 1) this.seek(0);
    else this.#goTo(this.index - 1);
  }

  seek(seconds) {
    this.position = seconds;
    if (this.element) this.element.currentTime = seconds;
    this.dispatchEvent(new Event('time'));
  }

  #goTo(i) {
    this.files[i].failed = false;
    this.#select(i);
    this.#apply();
    this.#changed();
  }

  /** After the end of a file (or one that can't be played): the next playable one. */
  #advance() {
    const next = this.files.findIndex((f, i) => i > this.index && !f.failed);
    if (next >= 0) this.#select(next);
    else {
      this.playing = false;
      if (!this.current?.failed) this.seek(0);
    }
    this.#apply();
    this.#changed();
  }

  #select(i) {
    this.index = i;
    this.position = 0;
    this.duration = 0;
    if (this.element) this.#load(0);
  }

  #load(at) {
    this.#revoke();
    if (!this.current) {
      this.element.removeAttribute('src');
      this.element.load();
      return;
    }
    this.#url = URL.createObjectURL(this.current.file);
    this.element.src = this.#url;
    if (at) this.element.currentTime = at;
  }

  #revoke() {
    if (this.#url) URL.revokeObjectURL(this.#url);
    this.#url = null;
  }

  #apply() {
    const el = this.element;
    if (!el || !this.#live) return;
    if (!this.playing) return el.pause();
    if (!this.current) return;
    el.play()?.catch((e) => {
      // AbortError: another file was picked meanwhile. Unplayable files report 'error'.
      if (e.name !== 'NotAllowedError' || this.element !== el) return;
      this.playing = false;
      this.#changed();
    });
  }

  #changed() {
    this.dispatchEvent(new Event('change'));
  }
}

/** 75 → "1:15", 3675 → "1:01:15" */
export function formatTime(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const pad = (n) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}
