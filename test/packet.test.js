import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CODEC, decodePacket, encodePacket, pcm16FromPlanar, planarFromPcm16 } from '../public/js/packet.js';

test('packet header round-trips', () => {
  const payload = new Uint8Array([1, 2, 3, 4, 5]);
  const buf = encodePacket({ codec: CODEC.OPUS, channels: 2, streamId: 0xdeadbeef, frame: 123456789012, hostTime: 98765.4321, frames: 960, payload });
  const p = decodePacket(buf);
  assert.equal(p.codec, CODEC.OPUS);
  assert.equal(p.channels, 2);
  assert.equal(p.streamId, 0xdeadbeef);
  assert.equal(p.frame, 123456789012);
  assert.equal(p.hostTime, 98765.4321);
  assert.equal(p.frames, 960);
  assert.deepEqual([...p.payload], [1, 2, 3, 4, 5]);
});

test('PCM16 round-trips within quantization error and clips', () => {
  const l = Float32Array.from({ length: 480 }, (_, i) => Math.sin(i / 10) * 0.9);
  const r = Float32Array.from({ length: 480 }, (_, i) => (i === 5 ? 2 : -Math.cos(i / 7) * 0.5));
  const [l2, r2] = planarFromPcm16(pcm16FromPlanar([l, r]), 2);
  for (let i = 0; i < 480; i++) {
    assert.ok(Math.abs(l2[i] - l[i]) < 1e-4);
    if (i !== 5) assert.ok(Math.abs(r2[i] - r[i]) < 1e-4);
  }
  assert.ok(r2[5] <= 1 && r2[5] > 0.999);
});

test('rejects short or foreign buffers', () => {
  assert.equal(decodePacket(new ArrayBuffer(4)), null);
  const buf = new ArrayBuffer(40);
  new Uint8Array(buf)[0] = 9;
  assert.equal(decodePacket(buf), null);
});
