// Playback worklet: a ring buffer addressed by host frame index, read by a
// resampler whose speed is steered so that each host frame is heard exactly when
// the main thread says it should be.
//
// The main thread sends a line `targetCtxFrame(label) = A + B·(label − F0)`. On every
// render quantum we compare the frame we are about to read with the one the line asks
// for at this moment, and nudge the playback rate (proportional control, at most
// ±0.5 %, below what ears notice). An error over 20 ms (stream start, latency change)
// snaps the read position instead, with a short fade-in.
//
// The module is also importable from Node for tests: nothing touches worklet globals at load.

const Processor = globalThis.AudioWorkletProcessor ?? class {};

export const RING_FRAMES = 1 << 18; // ~5.4 s at 48 kHz
const MASK = RING_FRAMES - 1;

export class PlayerCore {
  constructor(sampleRate, { gainPerSec = 0.5, maxCorrection = 0.005, snapSeconds = 0.02, fadeFrames = 256 } = {}) {
    this.sr = sampleRate;
    this.gainPerSec = gainPerSec;
    this.maxCorrection = maxCorrection;
    this.snapFrames = snapSeconds * sampleRate;
    this.fadeStep = 1 / fadeFrames;
    this.ring = [new Float32Array(RING_FRAMES), new Float32Array(RING_FRAMES)];
    this.reset();
  }

  reset() {
    this.ring[0].fill(0);
    this.ring[1].fill(0);
    this.high = null; // one past the newest frame written
    this.timing = null;
    this.pos = 0;
    this.locked = false;
    this.fade = 0;
    this.errorFrames = 0;
    this.step = 1;
    this.underrunQuanta = 0;
    this.resyncs = 0;
    this.late = 0;
    this.peak = 0;
  }

  setTiming(A, B, F0) {
    if (!(B > 0) || !Number.isFinite(A) || !Number.isFinite(F0)) return;
    this.timing = { A, B, F0 };
  }

  /** Label (host frame) that should be heard when context frame `c` is rendered. */
  targetLabel(c) {
    const t = this.timing;
    return t.F0 + (c - t.A) / t.B;
  }

  write(frame, channels) {
    frame = Math.round(frame);
    const n = channels[0].length;
    const right = channels[1] ?? channels[0];
    if (this.high === null || frame > this.high + RING_FRAMES / 2) {
      // First data, or a forward jump too large to bridge: start a fresh buffer.
      if (this.high !== null) {
        this.ring[0].fill(0);
        this.ring[1].fill(0);
        this.locked = false;
      }
      this.high = frame;
    }
    if (frame + n <= this.high - RING_FRAMES) {
      this.late++;
      return;
    }
    // Zero any gap left by lost packets so stale audio from a lap ago is never played.
    if (frame > this.high) {
      const gap = Math.min(frame - this.high, RING_FRAMES);
      let k = mod(this.high);
      for (let i = 0; i < gap; i++) {
        this.ring[0][k] = 0;
        this.ring[1][k] = 0;
        k = (k + 1) & MASK;
      }
    }
    let k = mod(frame);
    const L = this.ring[0];
    const R = this.ring[1];
    const left = channels[0];
    for (let i = 0; i < n; i++) {
      L[k] = left[i];
      R[k] = right[i];
      k = (k + 1) & MASK;
    }
    if (frame + n > this.high) this.high = frame + n;
  }

  /** Render `n` frames starting at context frame `c0` into `outL`/`outR`. */
  process(outL, outR, c0, n) {
    if (!this.timing || this.high === null) {
      outL.fill(0);
      outR.fill(0);
      return;
    }
    const target = this.targetLabel(c0);
    if (!this.locked || Math.abs(this.pos - target) > this.snapFrames) {
      if (this.locked) this.resyncs++;
      this.pos = target;
      this.locked = true;
      this.fade = 0;
    }
    this.errorFrames = this.pos - target;
    const errSec = this.errorFrames / this.sr;
    const corr = Math.max(-this.maxCorrection, Math.min(this.maxCorrection, -errSec * this.gainPerSec));
    const step = (1 / this.timing.B) * (1 + corr);
    this.step = step;

    const L = this.ring[0];
    const R = this.ring[1];
    const newest = this.high - 3;
    const oldest = this.high - RING_FRAMES + 2;
    let pos = this.pos;
    let fade = this.fade;
    let underrun = false;
    let peak = this.peak;
    for (let i = 0; i < n; i++) {
      if (pos >= newest || pos < oldest) {
        outL[i] = 0;
        outR[i] = 0;
        underrun = true;
        fade = 0;
      } else {
        const i0 = Math.floor(pos);
        const f = pos - i0;
        const k = mod(i0);
        const km = (k - 1) & MASK;
        const k1 = (k + 1) & MASK;
        const k2 = (k + 2) & MASK;
        const l = cubic(L[km], L[k], L[k1], L[k2], f) * fade;
        const r = cubic(R[km], R[k], R[k1], R[k2], f) * fade;
        outL[i] = l;
        outR[i] = r;
        const a = l < 0 ? -l : l;
        if (a > peak) peak = a;
        if (fade < 1) fade = Math.min(1, fade + this.fadeStep);
      }
      pos += step;
    }
    this.pos = pos;
    this.fade = fade;
    this.peak = peak;
    if (underrun) this.underrunQuanta++;
  }

  /** Snapshot for the UI; resets the peak meter. */
  stats() {
    const s = {
      locked: this.locked,
      errorMs: (this.errorFrames / this.sr) * 1000,
      ratePpm: this.timing ? (this.step * this.timing.B - 1) * 1e6 : 0,
      bufferMs: this.high === null ? 0 : ((this.high - this.pos) / this.sr) * 1000,
      underruns: this.underrunQuanta,
      resyncs: this.resyncs,
      late: this.late,
      peak: this.peak,
    };
    this.peak = 0;
    return s;
  }
}

const mod = (i) => ((i % RING_FRAMES) + RING_FRAMES) % RING_FRAMES;

// Catmull–Rom interpolation: flat enough in the audible band for small rate changes.
function cubic(xm1, x0, x1, x2, t) {
  const c1 = 0.5 * (x1 - xm1);
  const c2 = xm1 - 2.5 * x0 + 2 * x1 - 0.5 * x2;
  const c3 = 0.5 * (x2 - xm1) + 1.5 * (x0 - x1);
  return ((c3 * t + c2) * t + c1) * t + x0;
}

class PlayerProcessor extends Processor {
  constructor() {
    super();
    this.core = new PlayerCore(sampleRate);
    this.lastReport = 0;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'data') this.core.write(m.frame, m.channels);
      else if (m.type === 'timing') this.core.setTiming(m.A, m.B, m.F0);
      else if (m.type === 'reset') this.core.reset();
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    const L = out[0];
    const R = out[1] ?? out[0];
    this.core.process(L, R, currentFrame, L.length);
    if (currentFrame - this.lastReport >= sampleRate / 4) {
      this.lastReport = currentFrame;
      this.port.postMessage({ type: 'stats', ...this.core.stats() });
    }
    return true;
  }
}

if (typeof registerProcessor === 'function') registerProcessor('player-processor', PlayerProcessor);
