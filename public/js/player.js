// Synchronized playback of a host stream on this device.
//
// Target: the sound the host captured at host time T is heard here at local time
//   T − offset + latency + deviceOffset
// where `offset` (host clock − local clock) comes from ClockSync, `latency` is the
// shared buffer set by the host and `deviceOffset` is a per-device trim (e.g. for a
// Bluetooth speaker's extra delay).
import { ContextClock, LinearFit } from './clock.js';
import { SAMPLE_RATE } from './packet.js';
import { scheduleChirp } from './calibration.js';

export const isAndroid = /Android/.test(globalThis.navigator?.userAgent ?? '');

/**
 * 'playback' asks for large, stable buffers. On Android it selects AAudio's power-saving
 * mode (the deep buffer), whose reported latency our schedule can't rely on: phones played
 * about 200 ms early. 'interactive' selects the low-latency path instead.
 */
const LATENCY_HINT = isAndroid ? 'interactive' : 'playback';

export class Player extends EventTarget {
  constructor({ latencyMs = 300, offsetMs = 0, volume = 1 } = {}) {
    super();
    this.latencyMs = latencyMs;
    this.offsetMs = offsetMs;
    this.volume = volume;
    this.codecDelayFrames = 0;
    /** @type {(localPerf: number) => number} host − local clock offset in ms */
    this.clockOffset = () => NaN;
    this.hostFit = new LinearFit({
      max: 100,
      defaultSlope: 1000 / SAMPLE_RATE,
      maxDeviation: 5e-4,
      minSpan: SAMPLE_RATE * 2,
      outlierTolerance: 3,
    });
    this.lastFrame = null;
    this.lastPointFrame = -Infinity;
    this.stats = null;
  }

  /** Call from a user gesture (tap/click): browsers only start audio after one. */
  async init() {
    if (this.ctx) return this.ctx.resume();
    if (navigator.audioSession) {
      try {
        navigator.audioSession.type = 'playback'; // iOS: play even with the silent switch on
      } catch {
        // not supported
      }
    }
    const ctx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: LATENCY_HINT });
    this.ctx = ctx;
    const resumed = ctx.resume().catch(() => {});
    await ctx.audioWorklet.addModule(new URL('../worklets/player-processor.js', import.meta.url));
    this.node = new AudioWorkletNode(ctx, 'player-processor', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    this.gain = ctx.createGain();
    this.gain.gain.value = this.volume;
    this.node.connect(this.gain).connect(ctx.destination);
    this.node.port.onmessage = (e) => {
      if (e.data.type === 'stats') {
        this.stats = e.data;
        this.dispatchEvent(new CustomEvent('stats', { detail: e.data }));
      }
    };
    this.clock = new ContextClock(ctx);
    ctx.addEventListener('statechange', () => this.dispatchEvent(new Event('statechange')));
    this.timer = setInterval(() => this.#updateTiming(), 100);
    await resumed;
  }

  get state() {
    return this.ctx?.state ?? 'closed';
  }

  resume() {
    return this.ctx?.resume();
  }

  setVolume(v) {
    this.volume = v;
    if (this.gain) this.gain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
  }

  /** Forget the current stream (new stream id, codec change, host restart). */
  reset() {
    this.hostFit.clear();
    this.lastFrame = null;
    this.lastPointFrame = -Infinity;
    this.node?.port.postMessage({ type: 'reset' });
  }

  /** Register when the host captured `frame` (host performance time). */
  addTimePoint(frame, hostTime) {
    if (!Number.isFinite(hostTime)) return;
    const first = this.lastFrame === null;
    if (first || frame > this.lastFrame) this.lastFrame = frame;
    if (frame - this.lastPointFrame >= SAMPLE_RATE / 10 || frame < this.lastPointFrame) {
      // The host refitted its clock model (e.g. its first estimates were rough): start the line over.
      if (this.hostFit.size >= 3 && Math.abs(this.hostFit.predict(frame) - hostTime) > 5) this.hostFit.clear();
      this.hostFit.add(frame, hostTime);
      this.lastPointFrame = frame;
    }
    if (first) this.#updateTiming();
  }

  /** Queue decoded audio whose first sample carries host label `frame`. */
  write(frame, channels) {
    if (!this.node) return;
    this.node.port.postMessage(
      { type: 'data', frame, channels },
      channels.map((c) => c.buffer),
    );
  }

  #updateTiming() {
    if (!this.node || this.lastFrame === null || !this.clock.ready || this.ctx.state !== 'running') return;
    const offset = this.clockOffset(performance.now());
    if (!Number.isFinite(offset)) return;
    const sr = this.ctx.sampleRate;
    const shift = this.latencyMs + this.offsetMs - offset;
    const target = (h) => this.clock.ctxAt(this.hostFit.predict(h) + shift) * sr;
    const h1 = this.lastFrame;
    const A = target(h1);
    const B = (target(h1 + SAMPLE_RATE) - A) / SAMPLE_RATE;
    if (!Number.isFinite(A) || !(B > 0)) return;
    this.node.port.postMessage({ type: 'timing', A, B, F0: h1 + this.codecDelayFrames });
  }

  /** Play a short beep when the local clock reads `localPerf` (plus this device's trim). */
  beepAt(localPerf, accent = false) {
    if (this.ctx) scheduleBeep(this.ctx, this.clock, this.gain, localPerf + this.offsetMs, accent);
  }

  /** Calibration chirp at local time `localPerf`, without this device's trim: calibration measures it from 0. */
  chirpAt(localPerf) {
    if (this.ctx) scheduleChirp(this.ctx, this.clock, this.gain, localPerf);
  }

  get outputLatencyMs() {
    return ((this.ctx?.outputLatency || 0) + (this.ctx?.baseLatency || 0)) * 1000;
  }

  close() {
    clearInterval(this.timer);
    this.clock?.stop();
    this.node?.port.close();
    this.ctx?.close().catch(() => {});
    this.ctx = this.node = this.gain = this.clock = null;
  }
}

/** A short beep heard when performance.now() reads `perf`. */
function scheduleBeep(ctx, clock, destination, perf, accent) {
  if (!clock?.ready) return false;
  const t = clock.ctxAt(perf);
  if (!(t > ctx.currentTime + 0.02)) return false;
  const osc = ctx.createOscillator();
  osc.frequency.value = accent ? 1760 : 880;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(0.5, t + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0005, t + 0.09);
  osc.connect(g).connect(destination);
  osc.start(t);
  osc.stop(t + 0.1);
  return true;
}

/**
 * Beeps on a device that is not playing the stream (the host without local playback).
 * Create it from a click so the browser lets it make sound.
 */
export class Beeper {
  constructor() {
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    this.clock = new ContextClock(this.ctx);
    this.ctx.resume().catch(() => {});
  }

  /** Resolves once the output clock is mapped (a few hundred ms after creation). */
  async ready(timeoutMs = 1200) {
    const until = performance.now() + timeoutMs;
    while (!this.clock.ready && performance.now() < until) await new Promise((r) => setTimeout(r, 50));
    return this.clock.ready;
  }

  beepAt(perf, accent = false) {
    return scheduleBeep(this.ctx, this.clock, this.ctx.destination, perf, accent);
  }

  chirpAt(perf) {
    return scheduleChirp(this.ctx, this.clock, this.ctx.destination, perf);
  }

  close() {
    this.clock.stop();
    this.ctx.close().catch(() => {});
  }
}
