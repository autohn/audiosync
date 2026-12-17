import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CEILING, Volume } from '../public/worklets/capture-processor.js';

const N = 480;
const sine = (frame, amp) => amp * Math.sin((2 * Math.PI * 100 * frame) / 48000);

/** Feeds `blocks` blocks of `signal(frame)` through and returns what came out, in order. */
function run(volume, signal, blocks, start = 0) {
  const out = [];
  for (let b = start; b < start + blocks; b++) {
    const left = Float32Array.from({ length: N }, (_, i) => signal(b * N + i));
    out.push(...volume.push({ frame: b * N, left, right: left.slice() }));
  }
  return out;
}
const peak = (block) => block.left.reduce((a, v) => Math.max(a, Math.abs(v)), 0);

test('at 0 dB the audio passes unchanged and at once', () => {
  const out = run(new Volume(), (f) => sine(f, 1), 3);
  assert.equal(out.length, 3);
  for (const b of out) for (let i = 0; i < N; i++) assert.equal(b.left[i], Math.fround(sine(b.frame + i, 1)));
});

test('turning down scales, zero is silence', () => {
  const v = new Volume(0.5);
  assert.ok(Math.abs(peak(run(v, (f) => sine(f, 0.8), 3)[2]) - 0.4) < 1e-3);
  v.target = 0;
  assert.equal(peak(run(v, (f) => sine(f, 0.8), 3, 3)[2]), 0);
});

test('a boost raises quiet audio by exactly the gain', () => {
  const out = run(new Volume(3), (f) => sine(f, 0.1), 6);
  assert.ok(Math.abs(peak(out.at(-1)) - 0.3) < 1e-3);
});

test('a boost never exceeds the ceiling and never jumps, even at a sudden peak', () => {
  // A steady level whose peak arrives in the first samples of a block: shows the gain directly.
  const out = run(new Volume(3), (f) => (f < N * 4 + 3 ? 0.2 : 0.9), 12);
  const gains = out.flatMap((b) => [...b.left].map((v, i) => v / (b.frame + i < N * 4 + 3 ? 0.2 : 0.9)));
  for (const b of out) assert.ok(peak(b) <= CEILING + 1e-6);
  for (let i = 1; i < gains.length; i++) assert.ok(Math.abs(gains[i] - gains[i - 1]) < 0.01, `step at ${i}`);
});

test('switching the boost on and off loses and reorders nothing', () => {
  const v = new Volume();
  const out = run(v, (f) => sine(f, 0.9), 5);
  v.target = 3;
  out.push(...run(v, (f) => sine(f, 0.9), 5, 5));
  v.target = 1;
  out.push(...run(v, (f) => sine(f, 0.9), 400, 10));
  assert.deepEqual(out.map((b) => b.frame), Array.from({ length: 410 }, (_, b) => b * N));
  assert.ok(Math.abs(peak(out.at(-1)) - 0.9) < 1e-3);
});
