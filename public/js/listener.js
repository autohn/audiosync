// Listener: receives the host stream, keeps its clock aligned with the host and plays in sync.
import { Signaling } from './signaling.js';
import { ClockSync } from './clock.js';
import { CODEC, decodePacket } from './packet.js';
import { decodePcmPacket, OpusPacketDecoder, OPUS_DELAY_FRAMES, opusDecodeSupported } from './codecs.js';

/**
 * Events: 'state' (detail: 'connecting' | 'waiting-host' | 'connecting-host' | 'connected' | 'playing'),
 * 'config', 'stats', 'trim' (detail: this device's new trim in ms, from calibration), 'fatal',
 * 'promoted' (the host handed the room to this device).
 */
export class ListenerSession extends EventTarget {
  constructor({ room, iceServers, name, player }) {
    super();
    this.room = room;
    this.iceServers = iceServers;
    this.name = name;
    this.player = player;
    this.clockSync = new ClockSync();
    this.player.clockOffset = (t) => this.clockSync.offsetAt(t);
    this.signaling = new Signaling({ room, role: 'listener', name });
    this.hostId = null;
    this.gen = -1;
    this.streamId = null;
    this.config = null;
    this.state = 'connecting';
    this.lastAudioAt = -Infinity;
    this.pingSeq = 0;
    this.decoder = null;
  }

  async start() {
    this.opusSupported = await opusDecodeSupported();
    const s = this.signaling;
    s.addEventListener('welcome', (e) => {
      if (e.detail.hostId) this.#hostHere(e.detail.hostId);
      else if (this.#connected()) this.hostLeft = true;
      else this.#hostGone();
    });
    s.addEventListener('peer-joined', (e) => {
      if (e.detail.peer.role === 'host') this.#hostHere(e.detail.peer.id);
    });
    s.addEventListener('peer-left', (e) => {
      if (e.detail.id !== this.hostId) return;
      // Audio flows peer to peer: keep playing while the connection lasts.
      if (this.#connected()) this.hostLeft = true;
      else this.#hostGone();
    });
    s.addEventListener('host-changed', (e) => {
      if (e.detail.hostId === s.id) return this.dispatchEvent(new Event('promoted'));
      // The old host stops streaming now; the new one arrives as 'peer-joined' once it reconnects.
      this.#hostGone();
    });
    s.addEventListener('signal', (e) => {
      if (e.detail.from === this.hostId) this.#onSignal(e.detail.data);
    });
    s.addEventListener('fatal', (e) => this.dispatchEvent(new CustomEvent('fatal', { detail: e.detail })));
    s.addEventListener('connection', (e) => {
      if (!e.detail && !this.#connected()) this.#setState('connecting');
      this.dispatchEvent(new CustomEvent('connection', { detail: e.detail }));
    });
    s.connect();

    this.statsTimer = setInterval(() => this.#tick(), 1000);
  }

  #connected() {
    return this.pc?.connectionState === 'connected';
  }

  #hostHere(id) {
    this.hostId = id;
    this.hostLeft = false;
    if (this.#connected()) return;
    this.#setState('connecting-host');
    // The host may still hold our old connection (after a reload, or its own reconnect): ask for a fresh one.
    this.#requestOffer();
  }

  #hostGone() {
    this.hostId = null;
    this.hostLeft = false;
    this.config = null;
    this.#closePc();
    this.player.reset();
    this.#setState('waiting-host');
  }

  #requestOffer() {
    this.offerAskedAt = performance.now();
    if (this.hostId) this.signaling.send(this.hostId, { request: 'offer' });
  }

  #setState(st) {
    if (this.state === st) return;
    this.state = st;
    this.dispatchEvent(new CustomEvent('state', { detail: st }));
  }

  async #onSignal(data) {
    if (!data) return;
    try {
      if (data.sdp?.type === 'offer') {
        this.#closePc();
        this.gen = data.gen;
        this.offerAskedAt = performance.now();
        this.pendingCandidates = [];
        // A newer offer can arrive during any await below: stop once this pc is replaced.
        const pc = this.#createPc();
        await pc.setRemoteDescription(data.sdp);
        if (this.pc !== pc) return;
        for (const c of this.pendingCandidates.splice(0)) await pc.addIceCandidate(c);
        const answer = await pc.createAnswer();
        if (this.pc !== pc) return;
        await pc.setLocalDescription(answer);
        if (this.pc !== pc) return;
        this.signaling.send(this.hostId, { gen: data.gen, sdp: pc.localDescription.toJSON() });
      } else if (data.candidate && data.gen === this.gen && this.pc) {
        if (this.pc.remoteDescription) await this.pc.addIceCandidate(data.candidate);
        else this.pendingCandidates.push(data.candidate);
      }
    } catch (e) {
      console.warn('signal handling failed', e);
    }
  }

  #createPc() {
    const gen = this.gen;
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    this.pc = pc;
    pc.onicecandidate = (e) => {
      if (e.candidate && gen === this.gen) this.signaling.send(this.hostId, { gen, candidate: e.candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      if (gen !== this.gen) return;
      const st = pc.connectionState;
      if (st === 'connected') {
        clearTimeout(this.retryTimer);
        this.#setState('connected');
      } else if (st === 'failed' || st === 'disconnected') {
        // The host already left signaling: this connection was all that was left of it.
        if (st === 'failed' && this.hostLeft) return this.#hostGone();
        this.#setState('connecting-host');
        this.offerAskedAt = performance.now(); // the retry below asks; the watchdog waits
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(
          () => {
            if (this.hostLeft) this.#hostGone();
            else if (this.hostId && !this.#connected()) this.#requestOffer();
          },
          st === 'failed' ? 1000 : 8000,
        );
      }
    };
    pc.ondatachannel = (e) => {
      const ch = e.channel;
      ch.binaryType = 'arraybuffer';
      if (ch.label === 'ctrl') this.#setupCtrl(ch);
      else if (ch.label === 'clock') this.#setupClock(ch);
      else if (ch.label === 'audio') ch.onmessage = (ev) => this.#onAudio(ev.data);
    };
    return pc;
  }

  #setupCtrl(ch) {
    this.ctrl = ch;
    const hello = () =>
      ch.send(
        JSON.stringify({
          type: 'hello',
          name: this.name,
          codecs: this.opusSupported ? ['opus', 'pcm16'] : ['pcm16'],
        }),
      );
    if (ch.readyState === 'open') hello();
    else ch.onopen = hello;
    ch.onmessage = (e) => {
      let m;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      if (m.type === 'config') {
        this.config = m;
        this.player.latencyMs = m.latencyMs;
        this.dispatchEvent(new CustomEvent('config', { detail: m }));
      } else if (m.type === 'beep') {
        const offset = this.clockSync.offsetAt(performance.now());
        if (!Number.isFinite(offset)) return;
        for (let k = 0; k < m.count; k++) this.player.beepAt(m.at + k * m.interval - offset, k === 0);
      } else if (m.type === 'chirp' && Array.isArray(m.at)) {
        // Calibration: the host listens for these with its microphone.
        const offset = this.clockSync.offsetAt(performance.now());
        if (!Number.isFinite(offset)) return;
        for (const at of m.at.slice(0, 64)) if (Number.isFinite(at)) this.player.chirpAt(at - offset);
      } else if (m.type === 'trim' && Number.isFinite(m.ms)) {
        this.dispatchEvent(new CustomEvent('trim', { detail: m.ms }));
      }
    };
  }

  #setupClock(ch) {
    this.clockCh = ch;
    ch.onmessage = (e) => {
      const t3 = performance.now();
      const [, t0, t1, t2] = new Float64Array(e.data);
      this.clockSync.addSample(t0, t1, t2, t3);
    };
    const started = performance.now();
    const ping = () => {
      if (this.clockCh !== ch || ch.readyState === 'closed') return;
      if (ch.readyState === 'open') ch.send(new Float64Array([++this.pingSeq, performance.now()]).buffer);
      // Dense at first for a quick lock, then a steady trickle to follow drift.
      setTimeout(ping, performance.now() - started < 5000 ? 100 : 500);
    };
    ping();
  }

  #onAudio(buf) {
    const pkt = decodePacket(buf);
    if (!pkt) return;
    if (pkt.streamId !== this.streamId) {
      this.streamId = pkt.streamId;
      this.player.reset();
      this.decoder?.close();
      this.decoder = null;
    }
    this.lastAudioAt = performance.now();
    if (this.state === 'connected') this.#setState('playing');
    // Before the time point: the first one places the playback position right away.
    this.player.codecDelayFrames = pkt.codec === CODEC.OPUS ? OPUS_DELAY_FRAMES : 0;
    this.player.addTimePoint(pkt.frame, pkt.hostTime);
    if (pkt.codec === CODEC.PCM16) {
      this.player.write(pkt.frame, decodePcmPacket(pkt));
    } else if (pkt.codec === CODEC.OPUS && this.opusSupported) {
      this.decoder ??= new OpusPacketDecoder((frame, channels) => this.player.write(frame, channels));
      this.decoder.decode(pkt);
    }
  }

  #tick() {
    const now = performance.now();
    if (this.state === 'playing' && now - this.lastAudioAt > 1500) this.#setState('connected');
    // Watchdog: a lost request or offer would otherwise leave us waiting for good. It leaves a
    // connection that is still being set up alone (ICE may be slow) and repeats until one arrives.
    const st = this.pc?.connectionState;
    const broken = !this.pc || st === 'failed' || st === 'disconnected' || st === 'closed';
    if (this.hostId && !this.hostLeft && broken && now - (this.offerAskedAt ?? 0) > 8000) this.#requestOffer();
    const p = this.player.stats;
    const stats = {
      type: 'stats',
      rttMs: this.clockSync.minRtt,
      clockErrorMs: this.clockSync.uncertainty,
      driftPpm: this.clockSync.driftPpm,
      synced: this.clockSync.ready,
      bufferMs: p?.bufferMs ?? 0,
      errorMs: p?.errorMs ?? 0,
      underruns: p?.underruns ?? 0,
      resyncs: p?.resyncs ?? 0,
      outputLatencyMs: this.player.outputLatencyMs,
      offsetMs: this.player.offsetMs,
      playing: this.state === 'playing',
      audio: this.player.state,
    };
    this.lastStats = stats;
    this.dispatchEvent(new CustomEvent('stats', { detail: stats }));
    if (this.ctrl?.readyState === 'open') this.ctrl.send(JSON.stringify(stats));
  }

  setName(name) {
    this.name = name;
    if (this.ctrl?.readyState === 'open') this.ctrl.send(JSON.stringify({ type: 'name', name }));
  }

  #closePc() {
    clearTimeout(this.retryTimer);
    try {
      this.pc?.close();
    } catch {
      // ignore
    }
    this.pc = this.ctrl = this.clockCh = null;
    this.clockSync.reset();
  }

  close() {
    clearInterval(this.statsTimer);
    this.#closePc();
    this.decoder?.close();
    this.signaling.close();
  }
}
