// Host: captures audio and streams it to every listener over its own WebRTC connection (star).
//
// Per listener there are three data channels:
//   ctrl  — reliable, ordered JSON (config, stats, beeps)
//   clock — unreliable: NTP-style ping/pong, must never queue behind audio
//   audio — unordered, partially reliable: retransmits only while a packet can still be on time
import { Signaling } from './signaling.js';
import { Capture } from './capture.js';
import { encodePcmPacket, OpusPacketEncoder, opusEncodeSupported } from './codecs.js';
import { Player, Beeper } from './player.js';
import { MicRecorder, ROUNDS, SLOT_MS, WINDOW, chirpTemplate, findArrival, robustDelay, trimsFor } from './calibration.js';

const MAX_BUFFERED = 512 * 1024;

export class HostSession extends EventTarget {
  constructor({ room, iceServers, name = '' }) {
    super();
    this.room = room;
    this.iceServers = iceServers;
    this.peers = new Map();
    this.latencyMs = 300;
    this.gain = 1;
    this.bitrate = 128000;
    this.shareTrack = true;
    this.echoRemoval = true;
    this.streamId = 0;
    this.capture = null;
    this.opus = null;
    this.monitor = null;
    this.signaling = new Signaling({ room, role: 'host', name });
    this.levelPeak = 0;
    this.levelAt = 0;
  }

  async start() {
    this.opusSupported = await opusEncodeSupported(this.bitrate);
    const s = this.signaling;
    s.addEventListener('welcome', (e) => {
      for (const p of e.detail.peers) if (p.role === 'listener') this.#ensurePeer(p);
    });
    s.addEventListener('peer-joined', (e) => {
      if (e.detail.peer.role === 'listener') this.#ensurePeer(e.detail.peer);
    });
    s.addEventListener('peer-left', (e) => {
      // Audio flows peer to peer: a listener whose signaling dropped (screen off, network
      // blip) keeps playing, and is only dropped once its WebRTC connection is gone too.
      const peer = this.peers.get(e.detail.id);
      if (peer?.pc?.connectionState === 'connected') peer.away = true;
      else this.removePeer(e.detail.id);
    });
    s.addEventListener('signal', (e) => {
      const { from, data } = e.detail;
      const peer = this.peers.get(from);
      if (data?.request === 'offer') {
        // The listener has no working connection, whatever ours says (e.g. it reloaded).
        if (peer) peer.restartIfStale(true);
        else this.#ensurePeer({ id: from, name: '' });
        return;
      }
      peer?.onSignal(data);
    });
    s.addEventListener('host-changed', (e) => {
      if (e.detail.hostId !== s.id) this.dispatchEvent(new CustomEvent('handover', { detail: e.detail }));
    });
    s.addEventListener('fatal', (e) => this.dispatchEvent(new CustomEvent('fatal', { detail: e.detail })));
    s.addEventListener('connection', (e) => this.dispatchEvent(new CustomEvent('connection', { detail: e.detail })));
    s.connect();
  }

  /** Make listener `id` the host. Once the server agrees, 'handover' fires and this device is a listener. */
  handover(id) {
    this.signaling.handover(id);
  }

  #ensurePeer(info) {
    const existing = this.peers.get(info.id);
    if (existing) {
      if (info.name) existing.name = info.name;
      existing.away = false;
      existing.restartIfStale();
      this.#changed();
      return;
    }
    const peer = new HostPeer(this, info);
    this.peers.set(info.id, peer);
    peer.connect();
    this.#changed();
  }

  removePeer(id) {
    this.peers.get(id)?.close();
    if (!this.peers.delete(id)) return;
    this.listenersChanged();
    this.#changed();
  }

  #changed() {
    this.dispatchEvent(new Event('peers'));
  }

  peerChanged() {
    this.#changed();
  }

  /** Config every listener needs; sent on connect and whenever something changes. */
  config() {
    return {
      type: 'config',
      latencyMs: this.latencyMs,
      streamId: this.streamId,
      streaming: !!this.capture,
      source: this.capture?.label ?? null,
      nowPlaying: this.shareTrack ? (this.capture?.nowPlaying ?? null) : null,
    };
  }

  broadcastConfig() {
    for (const p of this.peers.values()) p.sendConfig();
  }

  setLatency(ms) {
    this.latencyMs = ms;
    if (this.monitor) this.monitor.latencyMs = ms;
    this.#updateEcho();
    this.broadcastConfig();
  }

  /** Volume of the broadcast, the same for every device. Heard after the shared delay. */
  setGain(gain) {
    this.gain = gain;
    this.capture?.setGain(gain);
  }

  /** Whether the listeners' speakers are removed from the microphone. */
  setEchoRemoval(on) {
    this.echoRemoval = on;
    this.#updateEcho();
  }

  #updateEcho(relearn = false) {
    this.capture?.removeListeners(this.echoRemoval ? this.latencyMs : null, relearn);
  }

  /** A listener started or stopped playing. */
  listenersChanged() {
    this.#updateEcho(true);
  }

  /** Whether listeners are told what is playing. */
  setShareTrack(on) {
    this.shareTrack = on;
    this.capture?.watchTitle(on);
    this.broadcastConfig();
  }

  /**
   * Starts a new capture. The running one is replaced only once the new one works,
   * so cancelling the picker leaves the current broadcast untouched.
   * @param {'display' | 'file' | 'mic' | 'test'} mode
   */
  async startCapture(mode, { suppressLocalPlayback = false, element } = {}) {
    const capture = new Capture();
    await capture.start({ mode, element, suppressLocalPlayback, gain: this.gain, readTitle: this.shareTrack });
    capture.setGain(this.gain); // the slider may have moved meanwhile
    this.stopCapture(false);
    this.capture = capture;
    this.#updateEcho();
    this.streamId = (Math.random() * 0xffffffff) >>> 0;
    capture.addEventListener('block', (e) => this.#onBlock(e.detail));
    capture.addEventListener('ended', () => this.stopCapture());
    capture.addEventListener('nowplaying', () => {
      if (this.capture !== capture) return;
      this.broadcastConfig();
      this.dispatchEvent(new Event('nowplaying'));
    });
    capture.watchTitle(this.shareTrack);
    this.monitor?.reset();
    this.broadcastConfig();
    this.dispatchEvent(new Event('capture'));
  }

  stopCapture(notify = true) {
    if (!this.capture) return;
    this.capture.stop();
    this.capture = null;
    this.opus?.close();
    this.opus = null;
    this.monitor?.reset();
    if (notify) {
      this.broadcastConfig();
      this.dispatchEvent(new Event('capture'));
    }
  }

  #onBlock(block) {
    let pcmPacket = null;
    let needOpus = false;
    for (const peer of this.peers.values()) {
      if (!peer.ready) continue;
      if (peer.codec === 'opus') needOpus = true;
      else peer.sendAudio((pcmPacket ??= encodePcmPacket(block, this.streamId)));
    }
    if (needOpus) {
      this.opus ??= new OpusPacketEncoder({
        onPacket: (pkt) => {
          for (const peer of this.peers.values()) if (peer.ready && peer.codec === 'opus') peer.sendAudio(pkt);
        },
        hostTimeOf: (f) => this.capture?.hostTimeOf(f) ?? NaN,
        bitrate: this.bitrate,
        streamId: this.streamId,
      });
      this.opus.encode(block);
    }

    const [l, r] = block.channels;
    for (let i = 0; i < l.length; i++) {
      const a = Math.max(Math.abs(l[i]), Math.abs(r[i]));
      if (a > this.levelPeak) this.levelPeak = a;
    }
    const now = performance.now();
    if (now - this.levelAt > 50) {
      this.dispatchEvent(new CustomEvent('level', { detail: this.levelPeak }));
      this.levelPeak = 0;
      this.levelAt = now;
    }

    if (this.monitor) {
      // Last: write() transfers the buffers to the worklet.
      this.monitor.addTimePoint(block.frame, block.hostTime);
      this.monitor.write(block.frame, block.channels);
    }
  }

  /** Phones suspend audio for calls and the like: call when the page is back or on a tap. */
  resume() {
    this.capture?.resume();
    this.monitor?.resume()?.catch(() => {});
  }

  /** Play the stream on the host too, in sync with everyone else. Call from a user gesture. */
  async setMonitor(on) {
    this.monitorWanted = on;
    if (!on) {
      this.monitor?.close();
      this.monitor = null;
      return;
    }
    if (this.monitor || this.monitorStarting) return;
    const player = new Player({ latencyMs: this.latencyMs });
    player.clockOffset = () => 0;
    this.monitorStarting = true;
    try {
      await player.init();
    } catch (e) {
      player.close();
      throw e;
    } finally {
      this.monitorStarting = false;
    }
    // Turned off (or the session closed) while starting: don't leave a second player running.
    if (!this.monitorWanted) return player.close();
    player.latencyMs = this.latencyMs;
    this.monitor = player;
  }

  /** Four beeps on every device at the same instant: an audible sync check. */
  async beep() {
    // Without local playback the host still beeps, through a small context of its own.
    // Created before any await: this runs inside the click, so audio is allowed.
    const local = this.monitor ?? (this.beeper ??= new Beeper());
    const msg = { type: 'beep', at: performance.now() + 1500, count: 4, interval: 500 };
    for (const p of this.peers.values()) p.send(msg);
    if (local === this.beeper) await this.beeper.ready();
    for (let k = 0; k < msg.count; k++) local.beepAt(msg.at + k * msg.interval, k === 0);
  }

  /**
   * Auto calibration (see calibration.js): this computer and each synced listener chirp
   * in turn, ROUNDS times (listeners without their trim), and every listener heard gets
   * the trim that lines it up with this computer. Call from a click. Resolves to null when no listener is ready, else
   * { hostHeard, devices: [{ name, trimMs | null }] }. `onListening(ms)` fires once
   * chirps are scheduled, with how long the recording will take.
   */
  async calibrate(onListening) {
    const peers = [...this.peers.values()].filter((p) => p.ready && p.stats?.synced);
    if (!peers.length) return null;
    // Both before any await: this runs inside the click, so audio is allowed.
    const local = this.monitor ?? (this.beeper ??= new Beeper());
    const mic = new MicRecorder();
    this.mic = mic;
    try {
      await mic.start();
      if (local === this.beeper) await this.beeper.ready();
      const order = [local, ...peers];
      const start = performance.now() + 1500;
      const slots = [];
      for (let r = 0; r < ROUNDS; r++) {
        order.forEach((_, who) => slots.push({ who, at: start + (r * order.length + who) * SLOT_MS }));
      }
      const timesOf = (who) => slots.filter((s) => s.who === who).map((s) => s.at);
      peers.forEach((p, i) => p.send({ type: 'chirp', at: timesOf(i + 1) }));
      for (const at of timesOf(0)) local.chirpAt(at);

      const end = slots.at(-1).at + WINDOW.after + 200;
      onListening?.(end - performance.now());
      await new Promise((r) => setTimeout(r, end - performance.now()));
      if (this.mic !== mic) throw new Error('stopped');

      const template = chirpTemplate(mic.sampleRate);
      const delays = order.map(() => []);
      for (const s of slots) {
        const { samples, perfAt } = mic.window(s.at - WINDOW.before, s.at + WINDOW.after);
        const i = findArrival(samples, template);
        if (i !== null) delays[s.who].push(perfAt(i) - s.at);
      }
      const [hostDelay, ...peerDelays] = delays.map(robustDelay);
      const trims = trimsFor(hostDelay, peerDelays);
      peers.forEach((p, i) => {
        if (trims[i] !== null) p.send({ type: 'trim', ms: trims[i] });
      });
      return {
        hostHeard: hostDelay !== null,
        devices: peers.map((p, i) => ({ name: p.name || p.id.slice(0, 6), trimMs: trims[i] })),
      };
    } finally {
      mic.stop();
      if (this.mic === mic) this.mic = null;
    }
  }

  close() {
    this.mic?.stop();
    this.mic = null;
    this.stopCapture(false);
    for (const p of this.peers.values()) p.close();
    this.peers.clear();
    this.monitorWanted = false;
    this.monitor?.close();
    this.beeper?.close();
    this.signaling.close();
  }
}

class HostPeer {
  constructor(session, { id, name }) {
    this.session = session;
    this.id = id;
    this.name = name || '';
    this.gen = 0;
    this.state = 'new';
    this.codec = null;
    this.ready = false;
    this.stats = null;
    this.createdAt = 0;
  }

  async connect() {
    const s = this.session;
    const gen = ++this.gen;
    this.createdAt = performance.now();
    this.ready = false;
    this.state = 'connecting';
    this.pendingCandidates = [];

    const pc = new RTCPeerConnection({ iceServers: s.iceServers });
    this.pc = pc;
    this.ctrl = pc.createDataChannel('ctrl', { ordered: true });
    this.clock = pc.createDataChannel('clock', { ordered: false, maxRetransmits: 0 });
    this.audio = pc.createDataChannel('audio', { ordered: false, maxPacketLifeTime: 200 });
    this.clock.binaryType = 'arraybuffer';
    this.audio.binaryType = 'arraybuffer';

    pc.onicecandidate = (e) => {
      if (e.candidate && gen === this.gen) s.signaling.send(this.id, { gen, candidate: e.candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      if (gen !== this.gen) return;
      const st = pc.connectionState;
      if (st === 'failed') this.#scheduleRestart(1000);
      else if (st === 'disconnected') this.#scheduleRestart(8000);
      else if (st === 'connected') clearTimeout(this.restartTimer);
      this.#setState(st === 'connected' ? (this.ready ? 'ready' : 'connected') : st);
    };

    this.ctrl.onopen = () => this.sendConfig();
    this.ctrl.onmessage = (e) => this.#onCtrl(e.data);
    this.clock.onmessage = (e) => {
      const t1 = performance.now();
      const req = new Float64Array(e.data);
      const res = new Float64Array([req[0], req[1], t1, performance.now()]);
      if (this.clock.readyState === 'open') this.clock.send(res.buffer);
    };

    try {
      const offer = await pc.createOffer();
      if (gen !== this.gen) return;
      await pc.setLocalDescription(offer);
      if (gen !== this.gen) return;
      s.signaling.send(this.id, { gen, sdp: pc.localDescription.toJSON() });
    } catch (e) {
      if (gen === this.gen) console.warn('offer failed', e);
    }
  }

  async onSignal(data) {
    const pc = this.pc;
    if (!data || data.gen !== this.gen || !pc) return;
    try {
      if (data.sdp) {
        await pc.setRemoteDescription(data.sdp);
        for (const c of this.pendingCandidates.splice(0)) await pc.addIceCandidate(c);
      } else if (data.candidate) {
        if (pc.remoteDescription) await pc.addIceCandidate(data.candidate);
        else this.pendingCandidates.push(data.candidate);
      }
    } catch (e) {
      console.warn('signal handling failed', e);
    }
  }

  #onCtrl(raw) {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.type === 'hello') {
      this.name = String(m.name ?? this.name).slice(0, 40);
      this.codec = this.session.opusSupported && m.codecs?.includes('opus') ? 'opus' : 'pcm16';
      this.ready = true;
      this.session.listenersChanged();
      this.sendConfig();
      this.#setState('ready');
    } else if (m.type === 'stats') {
      this.stats = m;
      this.session.peerChanged();
    } else if (m.type === 'name') {
      this.name = String(m.name ?? '').slice(0, 40);
      this.session.peerChanged();
    }
  }

  #setState(st) {
    this.state = st;
    this.session.peerChanged();
  }

  #scheduleRestart(ms) {
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => this.restart(), ms);
  }

  /**
   * Re-offer unless a connection is still being set up, or is healthy and the listener did not
   * ask: after a reload ours may still read 'connected' for many seconds while theirs is gone.
   */
  restartIfStale(requested = false) {
    const st = this.pc?.connectionState;
    const young = performance.now() - this.createdAt < 3000;
    if ((st === 'connected' && !requested) || ((st === 'new' || st === 'connecting') && young)) return;
    this.restart();
  }

  restart() {
    // A listener that left signaling can't receive an offer: drop it instead.
    if (this.away) return this.session.removePeer(this.id);
    this.#closePc();
    this.connect();
  }

  send(msg) {
    if (this.ctrl?.readyState === 'open') this.ctrl.send(JSON.stringify(msg));
  }

  sendConfig() {
    this.send({ ...this.session.config(), codec: this.codec });
  }

  sendAudio(packet) {
    const ch = this.audio;
    if (ch?.readyState !== 'open' || ch.bufferedAmount > MAX_BUFFERED) return;
    ch.send(packet);
  }

  #closePc() {
    clearTimeout(this.restartTimer);
    this.ready = false;
    try {
      this.pc?.close();
    } catch {
      // ignore
    }
    this.pc = this.ctrl = this.clock = this.audio = null;
  }

  close() {
    this.gen++;
    this.#closePc();
  }
}
