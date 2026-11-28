// Audio codecs. Opus through WebCodecs when both ends support it (~128 kbit/s),
// otherwise raw 16-bit PCM (~1.5 Mbit/s, fine on a local network).
import { CODEC, SAMPLE_RATE, encodePacket, pcm16FromPlanar, planarFromPcm16 } from './packet.js';

const OPUS_CONFIG = { codec: 'opus', sampleRate: SAMPLE_RATE, numberOfChannels: 2 };

/**
 * Opus output is shifted by the codec's algorithmic delay (pre-skip): a decoded frame
 * labelled N carries the sound captured at N − OPUS_DELAY_FRAMES. Listeners compensate so
 * Opus and PCM devices line up. Measured in Chrome WebCodecs: an impulse comes back exactly 312 frames late.
 */
export const OPUS_DELAY_FRAMES = 312;

export async function opusEncodeSupported(bitrate = 128000) {
  if (typeof AudioEncoder === 'undefined') return false;
  try {
    return !!(await AudioEncoder.isConfigSupported({ ...OPUS_CONFIG, bitrate })).supported;
  } catch {
    return false;
  }
}

export async function opusDecodeSupported() {
  if (typeof AudioDecoder === 'undefined') return false;
  try {
    return !!(await AudioDecoder.isConfigSupported(OPUS_CONFIG)).supported;
  } catch {
    return false;
  }
}

const toMicros = (frame) => Math.round((frame * 1e6) / SAMPLE_RATE);
const toFrame = (micros) => Math.round((micros * SAMPLE_RATE) / 1e6);

export function encodePcmPacket(block, streamId) {
  return encodePacket({
    codec: CODEC.PCM16,
    channels: 2,
    streamId,
    frame: block.frame,
    hostTime: block.hostTime,
    frames: block.channels[0].length,
    payload: pcm16FromPlanar(block.channels),
  });
}

export function decodePcmPacket(pkt) {
  return planarFromPcm16(pkt.payload, pkt.channels);
}

export class OpusPacketEncoder {
  /**
   * @param {(packet: ArrayBuffer) => void} onPacket
   * @param {(frame: number) => number} hostTimeOf maps a capture frame to host performance time
   */
  constructor({ onPacket, hostTimeOf, bitrate = 128000, streamId }) {
    this.onPacket = onPacket;
    this.hostTimeOf = hostTimeOf;
    this.bitrate = bitrate;
    this.streamId = streamId;
    this.failed = false;
    this.#open();
  }

  #open() {
    this.encoder = new AudioEncoder({
      output: (chunk) => {
        const payload = new Uint8Array(chunk.byteLength);
        chunk.copyTo(payload);
        const frame = toFrame(chunk.timestamp);
        this.onPacket(
          encodePacket({
            codec: CODEC.OPUS,
            channels: 2,
            streamId: this.streamId,
            frame,
            hostTime: this.hostTimeOf(frame),
            frames: toFrame(chunk.duration ?? 20000),
            payload,
          }),
        );
      },
      error: (e) => {
        console.warn('Opus encoder error, reopening', e);
        this.failed = true;
      },
    });
    this.encoder.configure({ ...OPUS_CONFIG, bitrate: this.bitrate, opus: { frameDuration: 20000, complexity: 8 } });
    this.failed = false;
  }

  encode(block) {
    if (this.failed || this.encoder.state === 'closed') this.#open();
    if (this.encoder.encodeQueueSize > 32) return; // encoder is falling behind: drop
    const [l, r] = block.channels;
    const n = l.length;
    const data = new Float32Array(n * 2);
    data.set(l, 0);
    data.set(r, n);
    const ad = new AudioData({
      format: 'f32-planar',
      sampleRate: SAMPLE_RATE,
      numberOfFrames: n,
      numberOfChannels: 2,
      timestamp: toMicros(block.frame),
      data,
    });
    this.encoder.encode(ad);
    ad.close();
  }

  close() {
    try {
      this.encoder.close();
    } catch {
      // already closed
    }
  }
}

export class OpusPacketDecoder {
  /** @param {(frame: number, channels: Float32Array[]) => void} onAudio */
  constructor(onAudio) {
    this.onAudio = onAudio;
    this.failed = false;
    this.#open();
  }

  #open() {
    this.decoder = new AudioDecoder({
      output: (ad) => {
        try {
          this.onAudio(toFrame(ad.timestamp), planarFromAudioData(ad));
        } finally {
          ad.close();
        }
      },
      error: (e) => {
        console.warn('Opus decoder error, reopening', e);
        this.failed = true;
      },
    });
    this.decoder.configure(OPUS_CONFIG);
    this.failed = false;
  }

  decode(pkt) {
    if (this.failed || this.decoder.state === 'closed') this.#open();
    if (this.decoder.decodeQueueSize > 32) return;
    this.decoder.decode(
      new EncodedAudioChunk({ type: 'key', timestamp: toMicros(pkt.frame), duration: toMicros(pkt.frames), data: pkt.payload }),
    );
  }

  close() {
    try {
      this.decoder.close();
    } catch {
      // already closed
    }
  }
}

function planarFromAudioData(ad) {
  const n = ad.numberOfFrames;
  const channels = ad.numberOfChannels;
  const out = [];
  try {
    for (let c = 0; c < channels; c++) {
      const a = new Float32Array(n);
      ad.copyTo(a, { planeIndex: c, format: 'f32-planar' });
      out.push(a);
    }
    return out;
  } catch {
    // Engines without format conversion: handle the native interleaved float layout.
  }
  if (ad.format === 'f32') {
    const inter = new Float32Array(n * channels);
    ad.copyTo(inter, { planeIndex: 0 });
    for (let c = 0; c < channels; c++) {
      const a = new Float32Array(n);
      for (let i = 0; i < n; i++) a[i] = inter[i * channels + c];
      out.push(a);
    }
    return out;
  }
  if (ad.format === 'f32-planar') {
    for (let c = 0; c < channels; c++) {
      const a = new Float32Array(n);
      ad.copyTo(a, { planeIndex: c });
      out.push(a);
    }
    return out;
  }
  throw new Error(`Unsupported AudioData format ${ad.format}`);
}
