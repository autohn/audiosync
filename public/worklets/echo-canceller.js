// Removes the listeners' speakers from the host's microphone.
//
// The browser's own echo cancellation knows only what this device plays. The listeners'
// sound is ours, though: they all play the stream we sent, one shared delay later. So the
// microphone hears voice + room(stream sent `delay` ago), and `room`, one filter for all
// speakers together with their reflections, can be learned and subtracted. The delay also
// keeps the voice and its own echo from being confused with each other.
//
// Two stages, on blocks of HOP frames:
//   1. A partitioned-block frequency-domain Kalman filter (Enzner & Vary, 2006) learns the
//      room. Its step follows how sure it is, so talking over the echo doesn't derail it.
//   2. Whatever it misses (speaker distortion, people moving) is turned down per frequency,
//      as far as the filter expects an error there.
//
// Loaded into the worklet next to capture-processor.js, importable from Node for tests.

export const HOP = 512;
const SIZE = HOP * 2;
const BINS = HOP + 1;
/** Echo is looked for from `delay − LEAD` on, for PARTS blocks: devices' latencies + the room. */
export const LEAD = 960; // 20 ms
const PARTS = 36; // 384 ms
const KEEP = 0.999; // how much of the room stays the same from block to block
const TRUST = KEEP * KEEP;
const FIRST_GUESS = 1e-2; // power of the unknown room per partition
const FLOOR = 0.06; // the second stage never mutes completely

/** In-place FFT of SIZE complex numbers. */
const fft = (() => {
  const cos = new Float64Array(HOP);
  const sin = new Float64Array(HOP);
  for (let i = 0; i < HOP; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / SIZE);
    sin[i] = Math.sin((2 * Math.PI * i) / SIZE);
  }
  const bits = Math.log2(SIZE);
  const rev = new Uint16Array(SIZE);
  for (let i = 0; i < SIZE; i++) rev[i] = (rev[i >> 1] >> 1) | ((i & 1) << (bits - 1));
  return (re, im) => {
    for (let i = 0; i < SIZE; i++) {
      const j = rev[i];
      if (j <= i) continue;
      let t = re[i];
      re[i] = re[j];
      re[j] = t;
      t = im[i];
      im[i] = im[j];
      im[j] = t;
    }
    for (let half = 1; half < SIZE; half <<= 1) {
      const step = HOP / half;
      for (let k = 0; k < half; k++) {
        const c = cos[k * step];
        const s = -sin[k * step];
        for (let a = k; a < SIZE; a += half * 2) {
          const b = a + half;
          const r = re[b] * c - im[b] * s;
          const q = re[b] * s + im[b] * c;
          re[b] = re[a] - r;
          im[b] = im[a] - q;
          re[a] += r;
          im[a] += q;
        }
      }
    }
  };
})();

const re = new Float64Array(SIZE);
const im = new Float64Array(SIZE);

/** Spectrum of the real signal in `re` (its lower half is left in re/im). */
const forward = () => {
  im.fill(0);
  fft(re, im);
};

/** Real signal in `re` of the spectrum whose lower half is in re/im. */
const inverse = () => {
  for (let i = 1; i < HOP; i++) {
    re[SIZE - i] = re[i];
    im[SIZE - i] = -im[i];
  }
  // The result is real, so a forward transform of the conjugate gives it directly.
  for (let i = 0; i < SIZE; i++) im[i] = -im[i];
  fft(re, im);
  for (let i = 0; i < SIZE; i++) re[i] /= SIZE;
};

const window = Float64Array.from({ length: SIZE }, (_, i) => Math.sin((Math.PI * (i + 0.5)) / SIZE));

export class EchoCanceller {
  constructor() {
    const spectra = () => Array.from({ length: PARTS }, () => new Float64Array(BINS));
    this.xr = spectra(); // what was sent, newest block at `head`
    this.xi = spectra();
    this.wr = spectra(); // the room
    this.wi = spectra();
    this.p = spectra(); // how uncertain it is
    this.head = 0;
    this.turn = 0;
    this.lastSent = new Float64Array(HOP);
    this.lastClean = new Float64Array(HOP);
    this.tail = new Float64Array(HOP);
    this.near = new Float64Array(BINS); // smoothed power of what isn't echo
    this.missed = new Float64Array(BINS); // expected power of the echo left over
    this.power = new Float64Array(BINS);
    this.gain = new Float64Array(BINS).fill(1);
    this.yr = new Float64Array(BINS);
    this.yi = new Float64Array(BINS);
    this.reset();
  }

  /** Forget the room: the shared delay changed. */
  reset() {
    for (let k = 0; k < PARTS; k++) {
      this.xr[k].fill(0);
      this.xi[k].fill(0);
      this.wr[k].fill(0);
      this.wi[k].fill(0);
      this.p[k].fill(FIRST_GUESS);
    }
    this.lastSent.fill(0);
  }

  /** The room changed (a device joined or left): doubt what was learned, but keep it. */
  relearn() {
    for (const p of this.p) p.fill(FIRST_GUESS);
  }

  /**
   * @param {Float32Array} mic HOP frames from the microphone
   * @param {Float32Array} sent what listeners were sent `delay − LEAD` frames before them
   * @param {Float32Array} out receives the previous HOP microphone frames without the echo
   */
  process(mic, sent, out) {
    const { yr, yi, near, missed, power, gain } = this;
    this.head = (this.head + PARTS - 1) % PARTS;
    for (let i = 0; i < HOP; i++) {
      re[i] = this.lastSent[i];
      re[HOP + i] = this.lastSent[i] = sent[i];
    }
    forward();
    this.xr[this.head].set(re.subarray(0, BINS));
    this.xi[this.head].set(im.subarray(0, BINS));

    // The echo as the filter knows it, and how wrong that may be.
    yr.fill(0);
    yi.fill(0);
    missed.fill(0);
    for (let k = 0; k < PARTS; k++) {
      const j = (this.head + k) % PARTS;
      const xr = this.xr[j];
      const xi = this.xi[j];
      const wr = this.wr[k];
      const wi = this.wi[k];
      const p = this.p[k];
      for (let f = 0; f < BINS; f++) {
        yr[f] += xr[f] * wr[f] - xi[f] * wi[f];
        yi[f] += xr[f] * wi[f] + xi[f] * wr[f];
        missed[f] += 0.5 * p[f] * (xr[f] * xr[f] + xi[f] * xi[f]);
      }
    }
    re.set(yr);
    im.set(yi);
    inverse();
    const clean = re.slice(HOP);
    for (let i = 0; i < HOP; i++) clean[i] = mic[i] - clean[i];

    re.fill(0, 0, HOP);
    re.set(clean, HOP);
    forward();
    const er = re.slice(0, BINS);
    const ei = im.slice(0, BINS);
    for (let f = 0; f < BINS; f++) {
      const e = er[f] * er[f] + ei[f] * ei[f];
      near[f] += 0.15 * (e - near[f]);
      power[f] = 1 / (missed[f] + Math.max(near[f], e) + 1e-9);
    }

    for (let k = 0; k < PARTS; k++) {
      const j = (this.head + k) % PARTS;
      const xr = this.xr[j];
      const xi = this.xi[j];
      const wr = this.wr[k];
      const wi = this.wi[k];
      const p = this.p[k];
      for (let f = 0; f < BINS; f++) {
        const m = p[f] * power[f];
        wr[f] += m * (xr[f] * er[f] + xi[f] * ei[f]);
        wi[f] += m * (xr[f] * ei[f] - xi[f] * er[f]);
        const x2 = xr[f] * xr[f] + xi[f] * xi[f];
        p[f] = TRUST * (1 - 0.5 * m * x2) * p[f] + (1 - TRUST) * (wr[f] * wr[f] + wi[f] * wi[f] + 1e-6);
      }
    }
    // A partition is HOP taps long; keep them so, a few at a time.
    for (let n = 0; n < 3; n++) {
      const k = (this.turn = (this.turn + 1) % PARTS);
      re.set(this.wr[k]);
      im.set(this.wi[k]);
      inverse();
      re.fill(0, HOP);
      forward();
      this.wr[k].set(re.subarray(0, BINS));
      this.wi[k].set(im.subarray(0, BINS));
    }

    // Second stage, on overlapping windows.
    for (let i = 0; i < HOP; i++) {
      re[i] = this.lastClean[i] * window[i];
      re[HOP + i] = clean[i] * window[HOP + i];
    }
    this.lastClean.set(clean);
    forward();
    for (let f = 0; f < BINS; f++) {
      const e = re[f] * re[f] + im[f] * im[f] + 1e-9;
      // Generous: devices drift a fraction of a millisecond, which the filter follows late.
      const left = 5 * missed[f] + 0.7 * (yr[f] * yr[f] + yi[f] * yi[f]);
      const g = Math.max(FLOOR, 1 - left / e);
      gain[f] += (g > gain[f] ? 0.4 : 0.8) * (g - gain[f]);
      re[f] *= gain[f];
      im[f] *= gain[f];
    }
    inverse();
    for (let i = 0; i < HOP; i++) {
      out[i] = this.tail[i] + re[i] * window[i];
      this.tail[i] = re[HOP + i] * window[HOP + i];
    }
  }
}

// Shared with capture-processor.js through the worklet's global scope: no import there, so
// browsers without module imports in worklets keep working.
globalThis.EchoCanceller = EchoCanceller;
