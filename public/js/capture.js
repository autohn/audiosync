// Host-side audio source: system / tab audio via the Screen Capture API, or a test signal.
import { ContextClock } from './clock.js';
import { SAMPLE_RATE } from './packet.js';

export class CaptureError extends Error {
  constructor(code, cause) {
    super(code);
    this.code = code;
    this.cause = cause;
  }
}

export function displayCaptureSupported() {
  return !!navigator.mediaDevices?.getDisplayMedia && typeof AudioWorkletNode !== 'undefined';
}

/**
 * Emits 'block' events: { frame, hostTime, channels: [Float32Array, Float32Array] }
 * and 'ended' when the user stops sharing.
 */
export class Capture extends EventTarget {
  /** @param {{ mode: 'display' | 'test', suppressLocalPlayback?: boolean, gain?: number }} opts */
  async start({ mode, suppressLocalPlayback = false, gain = 1 }) {
    // Create the context inside the user gesture so autoplay policy never blocks it.
    const ctx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
    this.ctx = ctx;
    const workletReady = ctx.audioWorklet.addModule(new URL('../worklets/capture-processor.js', import.meta.url));
    ctx.resume().catch(() => {});

    try {
      if (mode === 'display') {
        let stream;
        try {
          stream = await navigator.mediaDevices.getDisplayMedia({
            video: { frameRate: { ideal: 1, max: 5 }, width: { ideal: 640 }, height: { ideal: 360 } },
            audio: {
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
              channelCount: { ideal: 2 },
              sampleRate: { ideal: SAMPLE_RATE },
              suppressLocalAudioPlayback: suppressLocalPlayback,
              restrictOwnAudio: true, // keep this page's own playback out of system audio
            },
            systemAudio: 'include',
            windowAudio: 'system',
            selfBrowserSurface: 'exclude',
            surfaceSwitching: 'include',
            monitorTypeSurfaces: 'include',
            preferCurrentTab: false,
          });
        } catch (e) {
          throw new CaptureError(e?.name === 'NotAllowedError' ? 'denied' : 'failed', e);
        }
        const audio = stream.getAudioTracks()[0];
        if (!audio) {
          stream.getTracks().forEach((t) => t.stop());
          throw new CaptureError('no-audio');
        }
        this.stream = stream;
        const surface = stream.getVideoTracks()[0]?.getSettings?.().displaySurface;
        this.label = surface === 'browser' ? 'tab' : surface === 'window' ? 'window' : 'screen';
        // Chrome fixes this when capture starts (applyConstraints can't change it later),
        // and it only has an effect on a tab: screen and window audio keep playing locally.
        this.suppressed = this.label === 'tab' && audio.getSettings().suppressLocalAudioPlayback === true;
        for (const t of stream.getTracks()) t.addEventListener('ended', () => this.#ended(), { once: true });
      } else {
        this.label = 'test';
      }

      await workletReady;
      this.node = new AudioWorkletNode(ctx, 'capture-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 2,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers',
        processorOptions: { blockSize: 480, test: mode === 'test', gain },
      });
      if (this.stream) {
        this.source = ctx.createMediaStreamSource(new MediaStream(this.stream.getAudioTracks()));
        this.source.connect(this.node);
      }
      // The worklet must be pulled by the graph to run; route it into silence.
      const mute = ctx.createGain();
      mute.gain.value = 0;
      this.node.connect(mute).connect(ctx.destination);

      this.clock = new ContextClock(ctx);
      const startedAt = performance.now();
      this.node.port.onmessage = (e) => {
        const { frame, left, right } = e.data;
        // Hold back the first blocks until the audio clock reports real timestamps,
        // so listeners never lock onto a rough estimate and then jump.
        if (!(this.clock.ready && this.clock.approximate === false) && performance.now() - startedAt < 1500) return;
        this.dispatchEvent(
          new CustomEvent('block', { detail: { frame, hostTime: this.hostTimeOf(frame), channels: [left, right] } }),
        );
      };
      await ctx.resume();
    } catch (e) {
      this.stop();
      throw e instanceof CaptureError ? e : new CaptureError('failed', e);
    }
  }

  /** Volume of the captured audio: 1 leaves it as is, above 1 boosts it through a limiter. */
  setGain(gain) {
    this.node?.port.postMessage({ type: 'gain', value: gain });
  }

  /** Host performance time associated with capture frame `frame`. */
  hostTimeOf(frame) {
    if (!this.clock.ready) this.clock.sample();
    return this.clock.ready ? this.clock.perfAt(frame / SAMPLE_RATE) : performance.now();
  }

  #ended() {
    if (!this.ctx) return;
    this.stop();
    this.dispatchEvent(new Event('ended'));
  }

  stop() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.clock?.stop();
    this.node?.port.close();
    this.ctx?.close().catch(() => {});
    this.stream = this.node = this.source = this.clock = this.ctx = null;
  }
}
