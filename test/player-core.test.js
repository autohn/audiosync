import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PlayerCore } from '../public/worklets/player-processor.js';

const SR = 48000;

/**
 * Simulates host and listener running on clocks with different rates.
 * True time τ (s): host label h = hostRate·τ, listener context frame c = ctxRate·τ.
 * Goal: label h is heard at τ = h / hostRate + latency.
 */
function simulate({ hostPpm, ctxPpm, seconds, latency = 0.3, timingNoiseMs = 0.5, assumeNoDrift = true, lossEvery = 0, seed = 3 }) {
  const hostRate = SR * (1 + hostPpm * 1e-6);
  const ctxRate = SR * (1 + ctxPpm * 1e-6);
  const core = new PlayerCore(SR);
  let s = seed;
  const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32) - 0.5;

  const block = 480;
  let nextLabel = 0;
  let blockIndex = 0;
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  const errors = [];
  let lockedResyncs = null;
  let silent = 0;

  for (let c = 0; c < seconds * ctxRate; c += 128) {
    const tau = c / ctxRate;
    // Host produces blocks; they arrive 20 ms later.
    while (nextLabel / hostRate + 0.02 <= tau) {
      blockIndex++;
      if (!(lossEvery && blockIndex % lossEvery === 0)) {
        const ch = new Float32Array(block).fill(0.5);
        core.write(nextLabel, [ch, ch]);
      }
      nextLabel += block;
    }
    // Main thread refreshes the timing line every 100 ms with a noisy estimate.
    if (c % 4800 < 128 && nextLabel > 0) {
      const F0 = nextLabel;
      const noise = rand() * 2 * timingNoiseMs * 1e-3 * ctxRate;
      const B = assumeNoDrift ? 1 : ctxRate / hostRate;
      const A = ctxRate * (F0 / hostRate + latency) + noise;
      core.setTiming(A, B, F0);
    }
    core.process(outL, outR, c, 128);
    if (tau > 1 && lockedResyncs === null) lockedResyncs = core.resyncs;
    if (tau > 1) for (const v of outL) if (Math.abs(v) < 1e-6) silent++;
    const ideal = hostRate * (tau - latency);
    errors.push({ tau, err: (core.pos - 128 * core.step - ideal) / SR });
  }
  return { core, errors, silent, resyncsAfterLock: core.resyncs - (lockedResyncs ?? 0) };
}

test('locks on and stays within a millisecond despite 120 ppm of clock mismatch', () => {
  const { errors, resyncsAfterLock } = simulate({ hostPpm: 50, ctxPpm: -70, seconds: 120 });
  const tail = errors.filter((e) => e.tau > 30);
  const worst = Math.max(...tail.map((e) => Math.abs(e.err)));
  assert.ok(worst < 0.001, `worst error ${(worst * 1000).toFixed(3)} ms`);
  assert.equal(resyncsAfterLock, 0);
});

test('when the timing line includes the drift, the error is near zero', () => {
  const { errors } = simulate({ hostPpm: 50, ctxPpm: -70, seconds: 60, assumeNoDrift: false, timingNoiseMs: 0.2 });
  const tail = errors.filter((e) => e.tau > 20);
  const mean = tail.reduce((a, e) => a + e.err, 0) / tail.length;
  assert.ok(Math.abs(mean) < 0.0002, `mean error ${(mean * 1000).toFixed(3)} ms`);
});

test('lost packets become silence, not stale audio, and do not break the lock', () => {
  const lossy = simulate({ hostPpm: 0, ctxPpm: 0, seconds: 20, lossEvery: 7 });
  const clean = simulate({ hostPpm: 0, ctxPpm: 0, seconds: 20 });
  assert.equal(lossy.resyncsAfterLock, 0);
  assert.equal(clean.silent, 0);
  // Every 7th 10 ms block is missing: about 1/7 of the output is silence.
  const share = lossy.silent / (19 * SR);
  assert.ok(share > 0.12 && share < 0.16, `silent share ${share.toFixed(3)}`);
});

test('a big jump in the target snaps instead of slewing', () => {
  const core = new PlayerCore(SR);
  const ch = new Float32Array(48000).fill(0.25);
  core.write(0, [ch, ch]);
  core.setTiming(0, 1, 0);
  const L = new Float32Array(128);
  const R = new Float32Array(128);
  core.process(L, R, 0, 128);
  core.setTiming(-4800, 1, 0); // 100 ms later in the stream
  core.process(L, R, 128, 128);
  assert.equal(core.resyncs, 1);
  assert.ok(Math.abs(core.pos - (128 + 4800 + 128)) < 1);
});

test('the fade-in starts from silence after a snap', () => {
  const core = new PlayerCore(SR);
  const ch = new Float32Array(48000).fill(1);
  core.write(0, [ch, ch]);
  core.setTiming(-1000, 1, 0);
  const L = new Float32Array(128);
  const R = new Float32Array(128);
  core.process(L, R, 0, 128);
  assert.ok(L[0] < 0.01);
  assert.ok(L[127] > L[0]);
});
