import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LinearFit, ClockSync } from '../public/js/clock.js';

// Deterministic pseudo-random numbers so failures reproduce.
function rng(seed = 1) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

test('LinearFit recovers a line and clamps an implausible slope', () => {
  const fit = new LinearFit({ max: 50, defaultSlope: 1000, maxDeviation: 1e-3 });
  for (let x = 0; x < 20; x++) fit.add(x, 5 + x * 1000.2);
  assert.ok(Math.abs(fit.predict(100) - (5 + 100 * 1000.2)) < 1e-6);
  assert.ok(Math.abs(fit.invert(5 + 7 * 1000.2) - 7) < 1e-9);

  const wild = new LinearFit({ max: 50, defaultSlope: 1000, maxDeviation: 1e-3 });
  for (let x = 0; x < 20; x++) wild.add(x, x * 1100);
  assert.equal(wild.fit().slope, 1001);
});

test('LinearFit uses the default slope until the points span minSpan', () => {
  const fit = new LinearFit({ defaultSlope: 2, minSpan: 10 });
  fit.add(0, 0);
  fit.add(1, 5);
  fit.add(2, 10);
  assert.equal(fit.fit().slope, 2);
});

test('ClockSync finds the offset despite asymmetric queueing delay, and follows drift', () => {
  const rand = rng(7);
  const trueOffset = 12345.678; // host − local, ms
  const drift = 40e-6; // host clock runs 40 ppm fast
  const hostAt = (local) => local + trueOffset + local * drift;
  const sync = new ClockSync();
  let local = 1000;
  for (let i = 0; i < 120; i++) {
    local += 500;
    // 2–6 ms each way, plus occasional large one-way spikes (Wi‑Fi retries).
    const up = 2 + rand() * 4 + (rand() < 0.2 ? rand() * 60 : 0);
    const down = 2 + rand() * 4 + (rand() < 0.2 ? rand() * 60 : 0);
    const t0 = local;
    const t1 = hostAt(t0 + up);
    const t2 = t1 + 0.05;
    const t3 = t0 + up + down + 0.05;
    sync.addSample(t0, t1, t2, t3);
  }
  assert.ok(sync.ready);
  const now = local;
  const err = Math.abs(sync.offsetAt(now) - (hostAt(now) - now));
  assert.ok(err < 1.5, `offset error ${err.toFixed(3)} ms`);
  assert.ok(Math.abs(sync.driftPpm - 40) < 20, `drift ${sync.driftPpm.toFixed(1)} ppm`);
});

test('ClockSync starts over after a clock jump', () => {
  const sync = new ClockSync();
  let offset = 100;
  let local = 0;
  for (let i = 0; i < 40; i++) {
    local += 250;
    if (i === 20) offset = 900; // device slept, performance.now() paused
    sync.addSample(local, local + 2 + offset, local + 2 + offset, local + 4);
  }
  assert.ok(Math.abs(sync.offsetAt(local) - 900) < 1);
});

test('LinearFit ignores a stale first reading', () => {
  const fit = new LinearFit({ max: 100, defaultSlope: 1000, maxDeviation: 5e-4, minSpan: 5, outlierTolerance: 3 });
  fit.add(0.25, 0.25 * 1000 + 280); // 30 ms off
  for (let i = 1; i < 40; i++) fit.add(0.25 + i * 0.25, (0.25 + i * 0.25) * 1000 + 310 + (i % 3) * 0.2);
  assert.ok(Math.abs(fit.predict(20) - (20000 + 310.2)) < 0.3, `predicted ${fit.predict(20)}`);
});
