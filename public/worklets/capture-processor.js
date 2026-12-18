// Capture worklet: slices the captured stream into fixed blocks tagged with the
// context frame of their first sample. That frame index is the host timeline that
// every listener schedules against.
//
// The host's volume is applied here, before encoding, so it reaches every device alike.
//
// With `test: true` it ignores the input and synthesizes a click track (accent every
// fourth beat) over a soft chord: easy to hear whether devices are in sync.

// As in echo-canceller.js.
const HOP = 512;
const LEAD = 960;

const Processor = globalThis.AudioWorkletProcessor ?? class {};

export function testSignal(frame, sr) {
  const beatLen = Math.round(sr / 2); // 120 BPM
  const beat = Math.floor(frame / beatLen);
  const t = (frame - beat * beatLen) / sr;
  let s = 0;
  if (t < 0.06) {
    const f = beat % 4 === 0 ? 1760 : 880;
    s += Math.sin(2 * Math.PI * f * t) * Math.exp(-t * 70) * 0.7;
  }
  const ta = (frame % (sr * 60)) / sr;
  s += 0.05 * (Math.sin(2 * Math.PI * 220 * ta) + Math.sin(2 * Math.PI * 277.18 * ta) + Math.sin(2 * Math.PI * 329.63 * ta));
  return s;
}

export const CEILING = 0.95;
const RELEASE_FRAMES = 12000; // 250 ms at 48 kHz

/**
 * The host's volume. Up to 0 dB it only scales. A boost also goes through a limiter, which
 * turns the peaks down instead of clipping them. The limiter needs to see a peak coming, so
 * boosted blocks leave one block (10 ms) late; their frame labels keep them in sync.
 */
export class Volume {
  constructor(gain = 1) {
    this.target = gain;
    this.gain = gain;
    this.limit = 1; // limiter gain after the last finished block
    this.held = null;
  }

  /** Takes the next block { frame, left, right }, returns the ones ready to send. */
  push(block) {
    const boosting = this.gain > 1 || this.target > 1 || this.limit < 0.999;
    this.#scale(block);
    const ready = this.held ? [this.#limit(this.held, block)] : [];
    this.held = null;
    if (boosting) this.held = block;
    else {
      this.limit = 1;
      ready.push(block);
    }
    return ready;
  }

  /** Volume, gliding over the block to a new setting so a moving slider doesn't click. */
  #scale({ left, right }) {
    const from = this.gain;
    const to = this.target;
    this.gain = to;
    if (from === 1 && to === 1) return;
    const n = left.length;
    for (let i = 0; i < n; i++) {
      const g = from + ((to - from) * (i + 1)) / n;
      left[i] *= g;
      right[i] *= g;
    }
  }

  /** Keeps `block` under the ceiling, already easing down for a peak in `next`. */
  #limit(block, next) {
    const n = block.left.length;
    const gains = new Float32Array(n);
    let g = 1;
    for (const b of [next, block]) {
      for (let i = n - 1; i >= 0; i--) {
        const peak = Math.max(Math.abs(b.left[i]), Math.abs(b.right[i]));
        g = Math.min(1, g + 1 / n, peak > CEILING ? CEILING / peak : 1);
        if (b === block) gains[i] = g;
      }
    }
    for (let i = 0; i < n; i++) {
      this.limit = Math.min(gains[i], this.limit + (1 - this.limit) / RELEASE_FRAMES);
      block.left[i] *= this.limit;
      block.right[i] *= this.limit;
    }
    return block;
  }
}

const db = (v) => 20 * Math.log10(Math.max(v, 1e-6));

/**
 * Raises a quiet microphone to a normal level. Phones deliver raw sound very quietly: speech
 * near an iPhone may sit 30 dB below music. Follows the loud moments and moves slowly, so
 * pauses aren't pumped up. Only picks the gain: Volume applies it and limits the peaks.
 */
export class AutoLevel {
  static TARGET = -20; // dBFS, RMS of what is being said or played
  static MAX = 30; // dB
  static SOUND = -55; // dBFS: louder than this is sound; below, only if it stands out

  constructor() {
    this.gainDb = 0;
    this.floor = null; // background noise
    this.level = null; // the loud moments
  }

  /** Takes the next block of `seconds`, returns the gain for it. */
  update(left, right, seconds) {
    let sum = 0;
    for (let i = 0; i < left.length; i++) sum += left[i] * left[i] + right[i] * right[i];
    const now = db(Math.sqrt(sum / (2 * left.length)));
    // Digital silence (a microphone still starting up) says nothing about the room.
    if (now > -100) {
      this.floor = Math.min(now, (this.floor ?? now) + seconds);
      if (now > AutoLevel.SOUND || (now > this.floor + 10 && now > -75)) {
        this.level = Math.max(now, (this.level ?? now) - 1.5 * seconds);
        const want = Math.max(0, Math.min(AutoLevel.MAX, AutoLevel.TARGET - this.level));
        this.gainDb += Math.max(-60 * seconds, Math.min(15 * seconds, want - this.gainDb));
      }
    }
    return 10 ** (this.gainDb / 20);
  }
}

const SENT = 1 << 17; // frames remembered, 2.7 s at 48 kHz

/**
 * Feeds EchoCanceller (echo-canceller.js): collects the microphone into its blocks and finds
 * what listeners play during each. Cleaned sound comes out later, under its own frame labels.
 */
class ListenerEcho {
  constructor(delayFrames) {
    const { EchoCanceller } = globalThis;
    this.delay = delayFrames;
    this.canceller = new EchoCanceller();
    this.sent = new Float32Array(SENT);
    this.mic = new Float32Array(HOP);
    this.reference = new Float32Array(HOP);
    this.out = new Float32Array(HOP);
    this.fill = 0;
    this.started = false;
  }

  /** Remembers a block on its way to the listeners. */
  remember({ frame, left, right }) {
    for (let i = 0; i < left.length; i++) this.sent[(frame + i) % SENT] = (left[i] + right[i]) / 2;
  }

  /** Takes one microphone sample, calls emit(sample, frame) for each cleaned one. */
  push(sample, frame, emit) {
    this.mic[this.fill] = sample;
    if (++this.fill < HOP) return;
    this.fill = 0;
    const start = frame - HOP + 1;
    const from = start - this.delay + LEAD;
    for (let i = 0; i < HOP; i++) this.reference[i] = from + i < 0 ? 0 : this.sent[(from + i) % SENT];
    this.canceller.process(this.mic, this.reference, this.out);
    // The first output belongs to frames before the first input.
    if (this.started) for (let i = 0; i < HOP; i++) emit(this.out[i], start - HOP + i);
    this.started = true;
  }
}

class CaptureProcessor extends Processor {
  constructor(options) {
    super();
    const o = options?.processorOptions ?? {};
    this.blockSize = o.blockSize ?? 480;
    this.test = !!o.test;
    this.gain = o.gain ?? 1;
    this.volume = new Volume(this.gain);
    this.level = o.autoLevel ? new AutoLevel() : null;
    this.echo = null; // removes the listeners' speakers from a microphone
    this.next = 0; // frame after the last one added
    this.emit = (sample, frame) => this.#add(sample, sample, frame);
    this.#newBlock();
    this.port.onmessage = (e) => {
      if (e.data?.type === 'test') this.test = !!e.data.value;
      else if (e.data?.type === 'gain') this.gain = this.volume.target = e.data.value;
      else if (e.data?.type === 'echo') this.#setEcho(e.data);
    };
  }

  /** `delayMs`: when listeners play what they are sent; null turns the echo removal off. */
  #setEcho({ delayMs, relearn }) {
    const delay = Math.round((delayMs * sampleRate) / 1000);
    if (delayMs === null || !globalThis.EchoCanceller) this.echo = null;
    else if (!this.echo) this.echo = new ListenerEcho(delay);
    else if (this.echo.delay !== delay) {
      this.echo.delay = delay;
      this.echo.canceller.reset();
    } else if (relearn) this.echo.canceller.relearn();
  }

  #newBlock() {
    this.left = new Float32Array(this.blockSize);
    this.right = new Float32Array(this.blockSize);
    this.fill = 0;
    this.blockFrame = 0;
  }

  /** Keeps frame labels in a row: echo removal turned off leaves the frames it held unsent. */
  #add(l, r, frame) {
    if (frame - this.next > 0 && frame - this.next <= 2 * HOP) while (this.next < frame) this.#put(0, 0, this.next);
    this.#put(l, r, frame);
  }

  process(inputs) {
    const input = inputs[0] ?? [];
    const inL = input[0];
    const inR = input[1] ?? input[0];
    const n = inL?.length ?? 128;
    for (let i = 0; i < n; i++) {
      let l;
      let r;
      if (this.test) {
        l = r = testSignal(currentFrame + i, sampleRate);
      } else {
        l = inL ? inL[i] : 0;
        r = inR ? inR[i] : l;
      }
      if (this.echo) this.echo.push((l + r) / 2, currentFrame + i, this.emit);
      else this.#add(l, r, currentFrame + i);
    }
    return true;
  }

  #put(l, r, frame) {
    this.next = frame + 1;
    if (this.fill === 0) this.blockFrame = frame;
    this.left[this.fill] = l;
    this.right[this.fill] = r;
    if (++this.fill < this.blockSize) return;
    if (this.level) this.volume.target = this.gain * this.level.update(this.left, this.right, this.blockSize / sampleRate);
    for (const b of this.volume.push({ frame: this.blockFrame, left: this.left, right: this.right })) {
      this.echo?.remember(b);
      this.port.postMessage(b, [b.left.buffer, b.right.buffer]);
    }
    this.#newBlock();
  }
}

if (typeof registerProcessor === 'function') registerProcessor('capture-processor', CaptureProcessor);
