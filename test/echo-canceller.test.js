import { test } from 'node:test';
import assert from 'node:assert/strict';

// The capture worklet, run outside a browser.
globalThis.AudioWorkletProcessor = class {
  port = { postMessage: (block) => this.port.sink(block) };
};
globalThis.sampleRate = 48000;
globalThis.currentFrame = 0;
let CaptureProcessor;
globalThis.registerProcessor = (_, cls) => (CaptureProcessor = cls);
await import('../public/worklets/echo-canceller.js');
await import('../public/worklets/capture-processor.js');

const SR = 48000;
const DELAY_MS = 300;

/** Syllables of noise with a speech-like spectrum, `pause` s of silence from `pauseAt` on. */
function voice(seconds, pauseAt, pause) {
  let seed = 11;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  let low = 0;
  return Float64Array.from({ length: seconds * SR }, (_, i) => {
    const t = i / SR;
    low += 0.08 * (random() - low);
    const on = t % 0.4 < 0.25 && !(t >= pauseAt && t < pauseAt + pause);
    return on ? low * 0.05 * (1 + Math.sin(t * 5)) : 0;
  });
}

/**
 * A microphone in a room where two listeners play what it sends, with reflections. The loop is
 * closed: their echo is sent out again. Returns the level (dBFS) of what is sent in the pause,
 * once the voice itself is over, and while talking.
 */
function room(removal) {
  const pauseAt = 9;
  const near = voice(11, pauseAt, 1.5);
  const sent = new Float64Array(near.length + SR);
  const proc = new CaptureProcessor({ processorOptions: { gain: 1, autoLevel: true } });
  proc.port.sink = ({ frame, left }) => left.forEach((v, i) => (sent[frame + i] = v));
  if (removal) proc.port.onmessage({ data: { type: 'echo', delayMs: DELAY_MS } });
  const at = (ms) => Math.round((DELAY_MS + ms) * 48);
  const paths = [[at(30), 0.05], [at(34), -0.02], [at(41), 0.015], [at(37), 0.03], [at(60), -0.012], [at(90), 0.006]];
  for (let c = 0; c + 128 <= near.length; c += 128) {
    const mic = new Float32Array(128);
    for (let i = 0; i < 128; i++) {
      mic[i] = near[c + i];
      for (const [d, g] of paths) if (c + i >= d) mic[i] += g * sent[c + i - d];
    }
    globalThis.currentFrame = c;
    proc.process([[mic]]);
  }
  const level = (from, to) => {
    let sum = 0;
    for (let i = from * SR; i < to * SR; i++) sum += sent[i] * sent[i];
    return 10 * Math.log10(sum / ((to - from) * SR) + 1e-12);
  };
  return { pause: level(pauseAt + 0.1, pauseAt + 1.4), talking: level(6, 9) };
}

test('listeners in the room are removed from the microphone, the voice stays', () => {
  const off = room(false);
  const on = room(true);
  assert.ok(off.pause > off.talking - 15, `echo without removal: ${JSON.stringify(off)}`);
  assert.ok(on.pause < on.talking - 30, `echo with removal: ${JSON.stringify(on)}`);
  assert.ok(on.talking > -32, `voice with removal: ${JSON.stringify(on)}`);
});

test('turning removal on and off keeps frame labels in a row', () => {
  const proc = new CaptureProcessor({ processorOptions: { gain: 1, autoLevel: true } });
  const frames = [];
  proc.port.sink = ({ frame }) => frames.push(frame);
  for (let c = 0; c < SR; c += 128) {
    if (c === 128 * 100) proc.port.onmessage({ data: { type: 'echo', delayMs: DELAY_MS } });
    if (c === 128 * 200) proc.port.onmessage({ data: { type: 'echo', delayMs: null } });
    globalThis.currentFrame = c;
    proc.process([[new Float32Array(128).fill(0.1)]]);
  }
  assert.ok(frames.length > 90);
  for (let i = 1; i < frames.length; i++) {
    assert.equal(frames[i] - frames[i - 1], 480, `at block ${i}`);
  }
});
