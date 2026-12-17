import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AutoLevel } from '../public/worklets/capture-processor.js';

const N = 480;
const SEC = N / 48000;
const amp = (dbfs) => Math.SQRT2 * 10 ** (dbfs / 20); // of a sine with that RMS

/** Runs `seconds` of a sine at `dbfs(t)` RMS, returns the gain after it in dB. */
function run(level, seconds, dbfs, start = 0) {
  let gain;
  for (let b = 0; b < seconds / SEC; b++) {
    const a = amp(dbfs(start + b * SEC));
    const x = Float32Array.from({ length: N }, (_, i) => a * Math.sin((2 * Math.PI * 200 * i) / 48000));
    gain = level.update(x, x, SEC);
  }
  return 20 * Math.log10(gain);
}
const speech = (loud, noise) => (t) => (t % 0.5 < 0.3 ? loud : noise);

test('quiet speech is raised to the target within a few seconds', () => {
  const gain = run(new AutoLevel(), 3, speech(-45, -70));
  assert.ok(Math.abs(gain - 25) < 1.5, `${gain}`);
});

test('a loud microphone is left alone', () => {
  assert.equal(run(new AutoLevel(), 3, speech(-15, -60)), 0);
});

test('background noise alone is not raised', () => {
  assert.equal(run(new AutoLevel(), 10, () => -68), 0);
});

test('the gain holds through a pause', () => {
  const level = new AutoLevel();
  const before = run(level, 4, speech(-45, -70));
  assert.ok(Math.abs(run(level, 10, () => -70) - before) < 0.01);
});

test('sudden loud sound brings the gain down quickly', () => {
  const level = new AutoLevel();
  run(level, 4, speech(-45, -70));
  assert.ok(run(level, 0.5, () => -15) < 1);
});

test('steady quiet music is raised too, never above the maximum', () => {
  assert.ok(Math.abs(run(new AutoLevel(), 4, () => -50) - AutoLevel.MAX) < 0.5);
  assert.ok(run(new AutoLevel(), 6, speech(-60, -74)) <= AutoLevel.MAX + 1e-6);
});
