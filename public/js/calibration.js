// Auto calibration: the host plays a chirp on itself and on every listener in turn,
// hears them through its own microphone and moves each listener's trim so its chirp
// lands when the host's does. The microphone's own delay is the same for every chirp,
// so it cancels out; what is left is each device's output path (DAC, Bluetooth, air).
//
// The analysis is plain math and importable from Node for tests.
import { ContextClock } from './clock.js';
import { claimMicrophone } from './audio-session.js';

export const CHIRP = { f0: 1000, f1: 5000, duration: 0.05, attack: 0.003, release: 0.006, gain: 0.5 };
export const ROUNDS = 3;
export const SLOT_MS = 1000;
/** Search window around each scheduled chirp: devices may be early or late by hundreds of ms. */
export const WINDOW = { before: 300, after: 650 };
const MIN_PEAK_RATIO = 10; // correlation peak over its median: pure noise reaches ~6
// Peak over what a perfect copy would give: a chirp in a noisy, echoing room scores ~0.4,
// the test signal's clicks ~0.2 (they stand out from silence just as well as a chirp).
const MIN_MATCH = 0.3;
const AGREE_MS = 2;
const TRIM_LIMIT = 500; // the listener's trim slider range

/** Linear chirp with the same envelope scheduleChirp() draws, as the matched filter. */
export function chirpTemplate(sr) {
  const { f0, f1, duration: d, attack, release } = CHIRP;
  const n = Math.round(d * sr);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const env = Math.min(1, t / attack, (d - t) / release);
    out[i] = Math.sin(2 * Math.PI * (f0 * t + ((f1 - f0) * t * t) / (2 * d))) * env;
  }
  return out;
}

/** A chirp heard when performance.now() reads `perf`. */
export function scheduleChirp(ctx, clock, destination, perf) {
  if (!clock?.ready) return false;
  const t = clock.ctxAt(perf);
  if (!(t > ctx.currentTime + 0.02)) return false;
  const { f0, f1, duration: d, attack, release, gain } = CHIRP;
  const osc = ctx.createOscillator();
  osc.frequency.setValueAtTime(f0, t);
  osc.frequency.linearRampToValueAtTime(f1, t + d);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + attack);
  g.gain.setValueAtTime(gain, t + d - release);
  g.gain.linearRampToValueAtTime(0, t + d);
  osc.connect(g).connect(destination);
  osc.start(t);
  osc.stop(t + d + 0.01);
  return true;
}

// In-place radix-2 FFT; `re.length` must be a power of two.
function fft(re, im, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

/** c[k] = Σ x[k + i]·h[i] for every k where h fits inside x. */
export function correlate(x, h) {
  let n = 1;
  while (n < x.length + h.length) n <<= 1;
  const xr = new Float64Array(n);
  const xi = new Float64Array(n);
  const hr = new Float64Array(n);
  const hi = new Float64Array(n);
  xr.set(x);
  hr.set(h);
  fft(xr, xi, false);
  fft(hr, hi, false);
  for (let k = 0; k < n; k++) {
    // X · conj(H)
    const r = xr[k] * hr[k] + xi[k] * hi[k];
    const i = xi[k] * hr[k] - xr[k] * hi[k];
    xr[k] = r;
    xi[k] = i;
  }
  fft(xr, xi, true);
  const out = new Float64Array(Math.max(0, x.length - h.length + 1));
  for (let k = 0; k < out.length; k++) out[k] = xr[k] / n;
  return out;
}

/** Sample index in `x` where `template` starts, or null if it isn't clearly there. */
export function findArrival(x, template) {
  const c = correlate(x, template);
  if (!c.length) return null;
  const L = template.length;
  let norm = 0;
  for (let i = 0; i < L; i++) norm += template[i] * template[i];
  let energy = 0; // of x[k .. k + L)
  for (let i = 0; i < L; i++) energy += x[i] * x[i];
  // The strongest lag that looks like the chirp: a louder click elsewhere must not hide it.
  let best = 0;
  let at = -1;
  for (let k = 0; k < c.length; k++) {
    c[k] = Math.abs(c[k]);
    if (c[k] > best && energy > 0 && c[k] >= MIN_MATCH * Math.sqrt(energy * norm)) {
      best = c[k];
      at = k;
    }
    if (k + L < x.length) energy += x[k + L] * x[k + L] - x[k] * x[k];
  }
  const median = c.slice().sort()[c.length >> 1];
  if (!(best > 0) || best < MIN_PEAK_RATIO * median) return null;
  return at;
}

/** One delay from several rounds, or null unless at least two agree. */
export function robustDelay(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (v.length < 2) return null;
  const m = v[v.length >> 1];
  const near = v.filter((x) => Math.abs(x - m) <= AGREE_MS);
  if (near.length < 2) return null;
  return near.reduce((a, b) => a + b, 0) / near.length;
}

/**
 * Trim (ms) per device, from delays measured with trim 0: positive plays it later.
 * Devices line up with the host; if the host itself wasn't heard, with the median device.
 */
export function trimsFor(hostDelay, deviceDelays) {
  let ref = hostDelay;
  if (ref === null) {
    const heard = deviceDelays.filter((d) => d !== null).sort((a, b) => a - b);
    ref = heard.length ? heard[heard.length >> 1] : null;
  }
  return deviceDelays.map((d) =>
    d === null || ref === null ? null : Math.max(-TRIM_LIMIT, Math.min(TRIM_LIMIT, ref - d)),
  );
}

/** Records the host microphone with frames mapped to performance.now(). Create it from a click. */
export class MicRecorder {
  constructor() {
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    this.ctx.resume().catch(() => {});
    this.chunks = [];
  }

  get sampleRate() {
    return this.ctx.sampleRate;
  }

  async start() {
    const ctx = this.ctx;
    this.release = claimMicrophone();
    const worklet = ctx.audioWorklet.addModule(new URL('../worklets/capture-processor.js', import.meta.url));
    // Raw input: echo cancellation would remove exactly the chirps this computer plays.
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    await worklet;
    if (!this.ctx) throw new Error('stopped');
    this.node = new AudioWorkletNode(ctx, 'capture-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: { blockSize: 2048 },
    });
    ctx.createMediaStreamSource(this.stream).connect(this.node);
    const mute = ctx.createGain();
    mute.gain.value = 0;
    this.node.connect(mute).connect(ctx.destination);
    this.node.port.onmessage = (e) => this.chunks.push({ frame: e.data.frame, data: e.data.left });
    this.clock = new ContextClock(ctx);
    await ctx.resume();
    const until = performance.now() + 2000;
    while (!this.clock.ready && performance.now() < until) await new Promise((r) => setTimeout(r, 50));
    if (!this.clock.ready) throw new Error('microphone clock not ready');
  }

  /** Samples recorded between host times p0 and p1, and the time each index was heard. */
  window(p0, p1) {
    const sr = this.ctx.sampleRate;
    const first = Math.round(this.clock.ctxAt(p0) * sr);
    const samples = new Float32Array(Math.max(0, Math.round(this.clock.ctxAt(p1) * sr) - first));
    for (const { frame, data } of this.chunks) {
      const from = frame - first;
      if (from >= samples.length || from + data.length <= 0) continue;
      const skip = Math.max(0, -from);
      samples.set(data.subarray(skip, Math.min(data.length, samples.length - from)), from + skip);
    }
    return { samples, perfAt: (i) => this.clock.perfAt((first + i) / sr) };
  }

  stop() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.clock?.stop();
    this.node?.port.close();
    this.ctx?.close().catch(() => {});
    this.stream = this.node = this.clock = this.ctx = null;
    this.release?.();
  }
}
