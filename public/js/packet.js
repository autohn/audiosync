// Binary audio packet sent over the WebRTC data channel.
//
//  offset size  field
//  0      1     version (1)
//  1      1     codec (1 = PCM s16le interleaved, 2 = Opus)
//  2      1     channels
//  3      1     reserved
//  4      4     streamId (u32) — changes whenever the host restarts capture
//  8      8     frame (f64)    — index of the first sample on the host capture timeline
//  16     8     hostTime (f64) — host performance.now() at which that frame was captured
//  24     2     frames (u16)   — samples per channel in this packet
//  26     …     payload

export const CODEC = Object.freeze({ PCM16: 1, OPUS: 2 });
export const CODEC_NAME = Object.freeze({ 1: 'pcm16', 2: 'opus' });
export const HEADER_SIZE = 26;
export const SAMPLE_RATE = 48000;

export function encodePacket({ codec, channels, streamId, frame, hostTime, frames, payload }) {
  const buf = new ArrayBuffer(HEADER_SIZE + payload.byteLength);
  const dv = new DataView(buf);
  dv.setUint8(0, 1);
  dv.setUint8(1, codec);
  dv.setUint8(2, channels);
  dv.setUint8(3, 0);
  dv.setUint32(4, streamId >>> 0, true);
  dv.setFloat64(8, frame, true);
  dv.setFloat64(16, hostTime, true);
  dv.setUint16(24, frames, true);
  new Uint8Array(buf, HEADER_SIZE).set(payload);
  return buf;
}

export function decodePacket(buf) {
  if (buf.byteLength < HEADER_SIZE) return null;
  const dv = new DataView(buf);
  if (dv.getUint8(0) !== 1) return null;
  return {
    codec: dv.getUint8(1),
    channels: dv.getUint8(2),
    streamId: dv.getUint32(4, true),
    frame: dv.getFloat64(8, true),
    hostTime: dv.getFloat64(16, true),
    frames: dv.getUint16(24, true),
    payload: new Uint8Array(buf, HEADER_SIZE),
  };
}

/** Planar float32 → interleaved little-endian int16 bytes. */
export function pcm16FromPlanar(channels) {
  const n = channels[0].length;
  const c = channels.length;
  const out = new Int16Array(n * c);
  for (let ch = 0; ch < c; ch++) {
    const src = channels[ch];
    for (let i = 0; i < n; i++) {
      const s = Math.max(-1, Math.min(1, src[i]));
      out[i * c + ch] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
  }
  return new Uint8Array(out.buffer);
}

/** Interleaved little-endian int16 bytes → planar float32. */
export function planarFromPcm16(bytes, channels) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = Math.floor(bytes.byteLength / 2 / channels);
  const out = Array.from({ length: channels }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    for (let ch = 0; ch < channels; ch++) {
      out[ch][i] = dv.getInt16((i * channels + ch) * 2, true) / 0x8000;
    }
  }
  return out;
}
