// Host-side audio source: system / tab audio via the Screen Capture API, a media element
// playing the host's files, the microphone, or a test signal.
import { ContextClock } from './clock.js';
import { SAMPLE_RATE } from './packet.js';
import { LatestFrame, RemoteReader, TitleWatcher } from './now-playing.js';
import { claimMicrophone, keepOutputDevice } from './audio-session.js';

export class CaptureError extends Error {
  constructor(code, cause) {
    super(code);
    this.code = code;
    this.cause = cause;
  }
}

/**
 * Whether this browser can capture the sound of a tab or the screen: desktop Chromium only.
 * Safari and Firefox have getDisplayMedia too, but it gives them a picture without sound; only
 * Chromium knows the constraint below.
 */
export function audioCaptureSupported() {
  const media = navigator.mediaDevices;
  return (
    !!media?.getDisplayMedia &&
    !!media.getSupportedConstraints().suppressLocalAudioPlayback &&
    !/Android/.test(navigator.userAgent) &&
    typeof AudioWorkletNode !== 'undefined'
  );
}

/**
 * The browser insists on video with the sound. It is large enough to read the title off it only
 * when that is wanted. No ideal frame rate: frames dropped to meet one may include the last
 * change of a page that then stays still.
 */
const pictureSize = (readable) => ({
  frameRate: { max: 2 },
  width: { max: readable ? 1920 : 640 },
  height: { max: readable ? 1200 : 360 },
});

/**
 * Emits 'block' events: { frame, hostTime, channels: [Float32Array, Float32Array] },
 * 'nowplaying' when `nowPlaying`, `titleChanging` or `titleNotSeen` changes, and 'ended' when
 * the user stops sharing.
 * `flowing` resolves with the first block (sound fed in earlier is lost) or on stop().
 */
export class Capture extends EventTarget {
  #flowed;
  flowing = new Promise((resolve) => (this.#flowed = resolve));
  #track = null;

  /** Track set by setTrack(), or seen in the captured tab while watchTitle(true). */
  get nowPlaying() {
    return this.#track ?? this.titles?.track ?? null;
  }

  /** Whether `nowPlaying` is out of date: 'no', 'maybe' or 'yes' (the new name is being read). */
  get titleChanging() {
    return this.titles?.changing ?? 'no';
  }

  /** Looked for the name long enough to say it isn't there (the search goes on). */
  get titleNotSeen() {
    return !this.titleWanted || Boolean(this.titles?.notSeen);
  }

  /**
   * @param {{ mode: 'display' | 'file' | 'mic' | 'test', element?: HTMLMediaElement,
   *   suppressLocalPlayback?: boolean, gain?: number, readTitle?: boolean }} opts
   */
  async start({ mode, element, suppressLocalPlayback = false, gain = 1, readTitle = false }) {
    this.gain = gain;
    // Create the context inside the user gesture so autoplay policy never blocks it.
    const ctx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
    this.ctx = ctx;
    const workletReady = ctx.audioWorklet.addModule(new URL('../worklets/capture-processor.js', import.meta.url));
    const echoReady = mode === 'mic' && ctx.audioWorklet.addModule(new URL('../worklets/echo-canceller.js', import.meta.url));
    ctx.resume().catch(() => {});

    try {
      if (mode === 'display') {
        let stream;
        try {
          stream = await navigator.mediaDevices.getDisplayMedia({
            video: pictureSize(readTitle),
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
        const video = stream.getVideoTracks()[0];
        const surface = video?.getSettings?.().displaySurface;
        this.label = surface === 'browser' ? 'tab' : surface === 'window' ? 'window' : 'screen';
        // Chrome fixes this when capture starts (applyConstraints can't change it later),
        // and it only has an effect on a tab: screen and window audio keep playing locally.
        this.suppressed = this.label === 'tab' && audio.getSettings().suppressLocalAudioPlayback === true;
        this.#watchEnd();
      } else if (mode === 'mic') {
        this.label = 'mic';
        this.releaseMic = claimMicrophone();
        try {
          // Raw sound: the voice processing of calls ruins music. The worklet sets the level.
          this.stream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } },
          });
        } catch (e) {
          throw new CaptureError(e?.name === 'NotAllowedError' ? 'denied' : 'failed', e);
        }
        this.#watchEnd();
      } else {
        this.label = mode;
      }

      await workletReady;
      await echoReady;
      this.node = new AudioWorkletNode(ctx, 'capture-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 2,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers',
        processorOptions: { blockSize: 480, test: mode === 'test', autoLevel: mode === 'mic', gain },
      });
      if (this.stream) {
        this.source = ctx.createMediaStreamSource(new MediaStream(this.stream.getAudioTracks()));
        this.source.connect(this.node);
      } else if (element) {
        this.source = ctx.createMediaElementSource(element);
        this.source.connect(this.node);
      }
      // The worklet must be pulled by the graph to run; route it into silence.
      const mute = ctx.createGain();
      mute.gain.value = 0;
      this.node.connect(mute).connect(ctx.destination);
      keepOutputDevice(ctx);

      this.clock = new ContextClock(ctx);
      const startedAt = performance.now();
      this.node.port.onmessage = (e) => {
        const { frame, left, right } = e.data;
        this.#noticeSilence(left);
        // Hold back the first blocks until the audio clock reports real timestamps,
        // so listeners never lock onto a rough estimate and then jump.
        if (!(this.clock.ready && this.clock.approximate === false) && performance.now() - startedAt < 1500) return;
        this.#flowed();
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
    this.gain = gain;
    this.node?.port.postMessage({ type: 'gain', value: gain });
  }

  /**
   * Removes from the microphone what listeners play `delayMs` after it is captured; null
   * turns it off. `relearn`: their set has changed. See worklets/echo-canceller.js.
   */
  removeListeners(delayMs, relearn = false) {
    if (this.label === 'mic') this.node?.port.postMessage({ type: 'echo', delayMs, relearn });
  }

  resume() {
    if (this.ctx?.state !== 'running') this.ctx?.resume().catch(() => {});
  }

  /** Host performance time associated with capture frame `frame`. */
  hostTimeOf(frame) {
    if (!this.clock.ready) this.clock.sample();
    return this.clock.ready ? this.clock.perfAt(frame / SAMPLE_RATE) : performance.now();
  }

  /** For sources whose track is known, the host's files. */
  setTrack(track) {
    if (track?.title === this.#track?.title) return;
    this.#track = track;
    this.dispatchEvent(new Event('nowplaying'));
  }

  /** Starts or stops reading the name of the track off the captured tab (and only a tab). */
  async watchTitle(on) {
    const video = this.stream?.getVideoTracks()[0];
    const wanted = Boolean(on && video && this.label === 'tab' && LatestFrame.supported);
    this.titleWanted = wanted;
    if (!wanted) {
      this.titles?.close();
      this.titles = null;
    }
    // One change at a time: Chrome may lose the last of several made at once.
    this.resized = (this.resized ?? Promise.resolve())
      .then(() => video?.applyConstraints(pictureSize(this.titleWanted)))
      .catch(() => {}); // keeps the size it had
    await this.resized;
    if (!this.titleWanted || this.titles || video.readyState !== 'live') return;
    this.titles = new TitleWatcher({ frames: new LatestFrame(video), reader: new RemoteReader() });
    this.titles.addEventListener('change', () => this.dispatchEvent(new Event('nowplaying')));
    this.titles.start();
  }

  /** Sound after a second without it. Chrome may send no blocks at all for a silent tab. */
  #noticeSilence(samples) {
    const quiet = 0.0005 * Math.min(1, this.gain); // the host's volume is already applied
    if (!samples.some((v) => Math.abs(v) > quiet)) return;
    const now = performance.now();
    if (now - this.soundAt > 1000) this.titles?.gap(now);
    this.soundAt = now;
  }

  #watchEnd() {
    for (const t of this.stream.getTracks()) t.addEventListener('ended', () => this.#ended(), { once: true });
  }

  #ended() {
    if (!this.ctx) return;
    this.stop();
    this.dispatchEvent(new Event('ended'));
  }

  stop() {
    this.#flowed();
    this.watchTitle(false);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.clock?.stop();
    this.node?.port.close();
    this.ctx?.close().catch(() => {});
    this.stream = this.node = this.source = this.clock = this.ctx = null;
    this.releaseMic?.();
  }
}
