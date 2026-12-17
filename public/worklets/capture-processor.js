// Capture worklet: slices the captured stream into fixed blocks tagged with the
// context frame of their first sample. That frame index is the host timeline that
// every listener schedules against.
//
// The host's volume is applied here, before encoding, so it reaches every device alike.
//
// With `test: true` it ignores the input and synthesizes a click track (accent every
// fourth beat) over a soft chord: easy to hear whether devices are in sync.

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

class CaptureProcessor extends Processor {
  constructor(options) {
    super();
    const o = options?.processorOptions ?? {};
    this.blockSize = o.blockSize ?? 480;
    this.test = !!o.test;
    this.volume = new Volume(o.gain);
    this.#newBlock();
    this.port.onmessage = (e) => {
      if (e.data?.type === 'test') this.test = !!e.data.value;
      else if (e.data?.type === 'gain') this.volume.target = e.data.value;
    };
  }

  #newBlock() {
    this.left = new Float32Array(this.blockSize);
    this.right = new Float32Array(this.blockSize);
    this.fill = 0;
    this.blockFrame = 0;
  }

  process(inputs) {
    const input = inputs[0] ?? [];
    const inL = input[0];
    const inR = input[1] ?? input[0];
    const n = inL?.length ?? 128;
    for (let i = 0; i < n; i++) {
      if (this.fill === 0) this.blockFrame = currentFrame + i;
      let l;
      let r;
      if (this.test) {
        l = r = testSignal(currentFrame + i, sampleRate);
      } else {
        l = inL ? inL[i] : 0;
        r = inR ? inR[i] : l;
      }
      this.left[this.fill] = l;
      this.right[this.fill] = r;
      if (++this.fill === this.blockSize) {
        for (const b of this.volume.push({ frame: this.blockFrame, left: this.left, right: this.right })) {
          this.port.postMessage(b, [b.left.buffer, b.right.buffer]);
        }
        this.#newBlock();
      }
    }
    return true;
  }
}

if (typeof registerProcessor === 'function') registerProcessor('capture-processor', CaptureProcessor);
