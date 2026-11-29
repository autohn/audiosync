import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chirpTemplate, correlate, findArrival, robustDelay, trimsFor } from '../public/js/calibration.js';
import { testSignal } from '../public/worklets/capture-processor.js';

const SR = 48000;

function noise(n, level, seed = 7) {
  let s = seed;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = (((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32 - 0.5) * 2 * level);
  return out;
}

test('correlate matches the direct sum', () => {
  const x = noise(300, 1, 1);
  const h = noise(40, 1, 2);
  const c = correlate(x, h);
  assert.equal(c.length, 261);
  for (const k of [0, 17, 260]) {
    let sum = 0;
    for (let i = 0; i < h.length; i++) sum += x[k + i] * h[i];
    assert.ok(Math.abs(c[k] - sum) < 1e-9, `lag ${k}`);
  }
});

test('finds a quiet, echoed, inverted chirp under noise and a hum', () => {
  const h = chirpTemplate(SR);
  const x = noise(Math.round(0.95 * SR), 0.05);
  const at = 21337;
  for (let i = 0; i < h.length; i++) {
    x[at + i] -= 0.08 * h[i]; // speaker wired backwards
    x[at + 600 + i] -= 0.05 * h[i]; // a wall 4 m away
  }
  for (let i = 0; i < x.length; i++) x[i] += 0.1 * Math.sin((2 * Math.PI * 220 * i) / SR);
  const found = findArrival(x, h);
  assert.ok(Math.abs(found - at) <= 1, `found ${found}`);
});

test('reports nothing when no chirp was played', () => {
  const h = chirpTemplate(SR);
  assert.equal(findArrival(noise(Math.round(0.95 * SR), 0.05), h), null);
  assert.equal(findArrival(new Float32Array(Math.round(0.95 * SR)), h), null);
});

test('the test signal’s clicks are not taken for a chirp, but a chirp among them is found', () => {
  const h = chirpTemplate(SR);
  for (const start of [0, 10000, 30000, 77777]) {
    const x = Float32Array.from({ length: Math.round(0.95 * SR) }, (_, i) => 0.5 * testSignal(start + i, SR));
    assert.equal(findArrival(x, h), null, `clicks from frame ${start}`);
    for (let i = 0; i < h.length; i++) x[20000 + i] += 0.1 * h[i];
    assert.equal(findArrival(x, h), 20000, `chirp among clicks from frame ${start}`);
  }
});

test('a louder click elsewhere in the window does not hide a quiet chirp', () => {
  const h = chirpTemplate(SR);
  const x = Float32Array.from({ length: Math.round(0.95 * SR) }, (_, i) => (i < 3000 ? testSignal(i, SR) : 0));
  for (let i = 0; i < h.length; i++) x[25000 + i] += 0.02 * h[i]; // its raw correlation is below the click's
  assert.equal(findArrival(x, h), 25000);
});

test('robustDelay needs two agreeing rounds', () => {
  assert.equal(robustDelay([10, 10.5, 80]), 10.25);
  assert.equal(robustDelay([10, 40, 80]), null);
  assert.equal(robustDelay([10]), null);
  assert.equal(robustDelay([]), null);
});

test('trims line devices up with the host, or with each other without it', () => {
  // Host heard 50 ms after schedule; a Bluetooth speaker 230 ms; a phone 40 ms.
  assert.deepEqual(trimsFor(50, [230, 40, null]), [-180, 10, null]);
  assert.deepEqual(trimsFor(null, [230, 40, 60]), [-170, 20, 0]);
  assert.deepEqual(trimsFor(null, [null]), [null]);
  assert.deepEqual(trimsFor(0, [700, -620]), [-500, 500]); // the listener's slider range
});
