// Capture worklet: slices the captured stream into fixed blocks tagged with the
// context frame of their first sample. That frame index is the host timeline that
// every listener schedules against.
//
// With `test: true` it ignores the input and synthesizes a click track (accent every
// fourth beat) over a soft chord: easy to hear whether devices are in sync.

const Processor = globalThis.AudioWorkletProcessor ?? class {};

export function testSignal(frame, sr) {
  const beatLen = Math.round(sr / 2); // 120 BPM
  const beat = Math.floor(frame / beatLen);
  const t = (frame - beat * beatLen) / sr;
  let s = 0;
  if (t < 0.06) {
    const f = beat % 4 === 0 ? 1760 : 880;
    s += Math.sin(2 * Math.PI * f * t) * Math.exp(-t * 70) * 0.7;
  }
  const ta = (frame % (sr * 60)) / sr;
  s += 0.05 * (Math.sin(2 * Math.PI * 220 * ta) + Math.sin(2 * Math.PI * 277.18 * ta) + Math.sin(2 * Math.PI * 329.63 * ta));
  return s;
}

class CaptureProcessor extends Processor {
  constructor(options) {
    super();
    const o = options?.processorOptions ?? {};
    this.blockSize = o.blockSize ?? 480;
    this.test = !!o.test;
    this.#newBlock();
    this.port.onmessage = (e) => {
      if (e.data?.type === 'test') this.test = !!e.data.value;
    };
  }

  #newBlock() {
    this.left = new Float32Array(this.blockSize);
    this.right = new Float32Array(this.blockSize);
    this.fill = 0;
    this.blockFrame = 0;
  }

  process(inputs) {
    const input = inputs[0] ?? [];
    const inL = input[0];
    const inR = input[1] ?? input[0];
    const n = inL?.length ?? 128;
    for (let i = 0; i < n; i++) {
      if (this.fill === 0) this.blockFrame = currentFrame + i;
      let l;
      let r;
      if (this.test) {
        l = r = testSignal(currentFrame + i, sampleRate);
      } else {
        l = inL ? inL[i] : 0;
        r = inR ? inR[i] : l;
      }
      this.left[this.fill] = l;
      this.right[this.fill] = r;
      if (++this.fill === this.blockSize) {
        this.port.postMessage({ frame: this.blockFrame, left: this.left, right: this.right }, [
          this.left.buffer,
          this.right.buffer,
        ]);
        this.#newBlock();
      }
    }
    return true;
  }
}

if (typeof registerProcessor === 'function') registerProcessor('capture-processor', CaptureProcessor);
