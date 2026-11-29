import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpusPacketEncoder, OpusPacketDecoder } from '../public/js/codecs.js';
import { decodePacket, SAMPLE_RATE } from '../public/js/packet.js';

// Fakes that stamp output the way Chrome's WebCodecs does (measured): with a running sample
// count from the first input, whatever timestamps later inputs carry.
const OPUS_FRAMES = 960;
const micros = (frames) => (frames * 1e6) / SAMPLE_RATE;

class FakeAudioData {
  constructor({ timestamp, numberOfFrames, data }) {
    Object.assign(this, { timestamp, numberOfFrames, data, numberOfChannels: 2, format: 'f32-planar' });
  }
  copyTo(dest, { planeIndex }) {
    dest.set(this.data.subarray(planeIndex * this.numberOfFrames, (planeIndex + 1) * this.numberOfFrames));
  }
  close() {}
}

class FakeEncoder {
  constructor({ output }) {
    this.output = output;
    this.state = 'unconfigured';
    this.encodeQueueSize = 0;
    this.base = null;
    this.buffered = 0;
    this.produced = 0;
  }
  configure() {
    this.state = 'configured';
  }
  encode(ad) {
    this.base ??= ad.timestamp;
    this.buffered += ad.numberOfFrames;
    while (this.buffered >= OPUS_FRAMES) {
      this.buffered -= OPUS_FRAMES;
      const timestamp = this.base + micros(this.produced);
      this.produced += OPUS_FRAMES;
      this.output({ timestamp, duration: micros(OPUS_FRAMES), byteLength: 1, copyTo: (d) => (d[0] = 7) });
    }
  }
  close() {
    this.state = 'closed';
  }
}

class FakeDecoder {
  constructor({ output }) {
    this.output = output;
    this.state = 'unconfigured';
    this.decodeQueueSize = 0;
    this.base = null;
    this.produced = 0;
    this.queued = [];
  }
  configure() {
    this.state = 'configured';
  }
  decode(chunk) {
    this.queued.push(chunk); // output comes later, as in a real (asynchronous) decoder
  }
  flush() {
    for (const chunk of this.queued.splice(0)) {
      this.base ??= chunk.timestamp;
      const timestamp = this.base + micros(this.produced);
      this.produced += OPUS_FRAMES;
      // Content marker: every sample carries the timestamp the chunk was sent with.
      const data = new Float32Array(OPUS_FRAMES * 2).fill(chunk.timestamp);
      this.output(new FakeAudioData({ timestamp, numberOfFrames: OPUS_FRAMES, data }));
    }
  }
  close() {
    this.state = 'closed';
  }
}

Object.assign(globalThis, {
  AudioEncoder: FakeEncoder,
  AudioDecoder: FakeDecoder,
  AudioData: FakeAudioData,
  EncodedAudioChunk: class {
    constructor(init) {
      Object.assign(this, init);
    }
  },
});

test('Opus packets keep their capture frames across a gap in the encoder input', () => {
  const frames = [];
  const enc = new OpusPacketEncoder({ onPacket: (p) => frames.push(decodePacket(p).frame), hostTimeOf: (f) => f, streamId: 1 });
  const block = (frame) => ({ frame, channels: [new Float32Array(480), new Float32Array(480)] });
  for (let b = 0; b < 4; b++) enc.encode(block(b * 480));
  // No Opus listener for 10 s, then capture frames resume where the capture clock is now.
  for (let b = 0; b < 4; b++) enc.encode(block(480000 + b * 480));
  assert.deepEqual(frames, [0, 960, 480000, 480960]);
});

test('decoded Opus audio is labelled by its own packet despite loss and reordering', () => {
  const out = [];
  const dec = new OpusPacketDecoder((frame, channels) => out.push([frame, channels[0][0]]));
  // Packet 1920 is lost; 3840 overtakes 2880.
  for (const frame of [0, 960, 3840, 2880]) dec.decode({ frame, frames: OPUS_FRAMES, payload: new Uint8Array(1) });
  dec.decoder.flush();
  assert.deepEqual(
    out.map(([f]) => f),
    [0, 960, 3840, 2880],
  );
  // The label and the audio belong to the same packet.
  for (const [frame, marker] of out) assert.equal(marker, Math.round(micros(frame)));
});
