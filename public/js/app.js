import { t, initLanguage, onLanguageChange } from './i18n.js';
import { initSettings } from './theme-settings.js';
import { newRoomCode, forgetIdentity, moveIdentity, configureSignaling } from './signaling.js';
import { HostSession } from './host.js';
import { ListenerSession } from './listener.js';
import { Player, isAndroid } from './player.js';
import { audioCaptureSupported } from './capture.js';
import { FilePlayer, formatTime } from './file-player.js';
import { FADER_MAX, HOME_POSITION, dbLabel, dbToGain, faderToDb, snapToHome } from './fader.js';
import { trackInfo } from './now-playing.js';
import { qrSvg } from './qr.js';

const $ = (id) => document.getElementById(id);
const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(`audiosync:${key}`);
      return v === null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`audiosync:${key}`, JSON.stringify(value));
    } catch {
      // storage unavailable
    }
  },
};

// Android trims saved before the switch to low-latency output (see player.js) no longer
// fit, so trims measured since then live under their own key.
const OFFSET_KEY = isAndroid ? 'offsetLowLatency' : 'offset';

const ROOM_RE = /^[A-Z0-9]{4,12}$/;
// Numbers with units are isolated left-to-right so they read "−1.2 ms" in right-to-left languages too.
const ltr = (s) => `\u2066${s}\u2069`;
const ms = (v, digits = 0, sign = '') => ltr(`${sign}${v.toFixed(digits)}\u00a0${t('ms')}`);
const fmtMs = (v, digits = 0) => (Number.isFinite(v) ? ms(v, digits) : '—');

function show(view) {
  for (const el of document.querySelectorAll('.view')) el.hidden = el.id !== `view-${view}`;
}

// Views re-render on language change: sessions keep running, only text is redrawn.
const onLang = (fn) => onLanguageChange(fn);

let failKey = null;
function fail(key) {
  failKey = key;
  $('error-text').textContent = t(key);
  show('error');
}
onLang(() => {
  if (failKey) $('error-text').textContent = t(failKey);
});

function defaultDeviceName() {
  const ua = navigator.userAgent;
  const kind = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Mac/.test(ua)
          ? 'Mac'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Linux/.test(ua)
              ? 'Linux'
              : 'Device';
  return `${kind} ${String(Math.floor(Math.random() * 90) + 10)}`;
}

function deviceName() {
  let name = store.get('name', null);
  if (!name) {
    name = defaultDeviceName();
    store.set('name', name);
  }
  return name;
}

let configPromise = null;
function loadConfig() {
  configPromise ??= (async () => {
    try {
      const r = await fetch('api/config', { cache: 'no-store' });
      if (r.ok) {
        const cfg = await r.json();
        configureSignaling(cfg); // WebSocket on Cloudflare, SSE on the Node server
        return cfg;
      }
    } catch {
      // fall through
    }
    return { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }], lanUrls: [] };
  })();
  return configPromise;
}

function showVersion() {
  loadConfig().then((cfg) => {
    if (typeof cfg.version !== 'string') return;
    $('app-version').textContent = ltr(`v${cfg.version}`);
    $('app-version').hidden = false;
  });
}

function bindServerStatus(session) {
  session.addEventListener('connection', (e) => ($('server-status').hidden = e.detail));
}

let wakeLock = null;
async function keepAwake() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible' && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
    }
  } catch {
    // not allowed (battery saver, iframe…): playback still works while the screen is on
  }
}

// What the system media controls show while this page plays (iOS lock screen and
// Control Center, Chrome's media hub): the track if the host shares it, otherwise the app
// name and room code, with the app icon.
// iOS ignores SVG artwork, so the icon also ships as a PNG.
function setNowPlaying(code, track = null) {
  if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track?.title ?? 'AudioSync',
      artist: track ? track.artist : code,
      artwork: [
        { src: new URL('apple-touch-icon.png', location.href).href, sizes: '180x180', type: 'image/png' },
        { src: new URL('icon-512.png', location.href).href, sizes: '512x512', type: 'image/png' },
      ],
    });
  } catch {
    // metadata not supported
  }
}

// ---------------------------------------------------------------- home

function home() {
  show('home');
  $('btn-create').onclick = () => {
    const code = newRoomCode();
    history.pushState(null, '', `./?host=${code}`);
    host(code, true);
  };
  $('join-form').onsubmit = (e) => {
    e.preventDefault();
    const code = $('join-code').value.trim().toUpperCase();
    if (!ROOM_RE.test(code)) {
      $('join-code').focus();
      return;
    }
    history.pushState(null, '', `./?room=${code}`);
    listen(code);
  };
  $('join-code').oninput = (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  };
}

// ---------------------------------------------------------------- host

async function host(code, freshCode = false) {
  if (!window.isSecureContext) return fail('insecure');
  show('host');
  setNowPlaying(code);
  const cfg = await loadConfig();
  const session = new HostSession({ room: code, iceServers: cfg.iceServers, name: deviceName() });
  bindServerStatus(session);
  session.addEventListener('fatal', (e) => {
    if (e.detail.code === 'host-exists' && freshCode) {
      // Someone already uses this random code: take another one.
      session.close();
      forgetIdentity(code, 'host');
      const next = newRoomCode();
      history.replaceState(null, '', `./?host=${next}`);
      host(next, true);
      return;
    }
    session.close();
    fail(e.detail.code === 'host-exists' ? 'fatalHostExists' : e.detail.code === 'room-full' ? 'fatalRoomFull' : 'fatalIdTaken');
  });

  // Room & share link
  $('host-code').textContent = code;
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  // Share links keep the page's own path, so they also work under a prefix (auto.hn/as/).
  const bases = local && cfg.lanUrls?.length ? cfg.lanUrls.map((u) => `${u}/`) : [new URL('./', location.href).href];
  const select = $('host-link-select');
  select.hidden = bases.length < 2;
  select.replaceChildren(...bases.map((b) => new Option(new URL(b).host, b)));
  const renderLink = () => {
    const url = `${select.value || bases[0]}?room=${code}`;
    $('host-link').textContent = url;
    $('host-qr').innerHTML = qrSvg(url, { dark: '#0b0a10', light: '#ffffff' });
    $('cert-hint').hidden = !(local && cfg.lanUrls?.length);
    $('btn-copy').onclick = async () => {
      try {
        await navigator.clipboard.writeText(url);
        $('btn-copy').textContent = t('copied');
        setTimeout(() => ($('btn-copy').textContent = t('copy')), 1500);
      } catch {
        getSelection().selectAllChildren($('host-link'));
      }
    };
  };
  select.onchange = renderLink;
  renderLink();

  // Source
  const canCapture = audioCaptureSupported();
  const files = new FilePlayer();

  const srcLabels = { screen: 'srcScreen', window: 'srcWindow', tab: 'srcTab', file: 'srcFile', mic: 'srcMic', test: 'srcTest' };
  const renderSource = () => {
    const active = !!session.capture;
    const label = session.capture?.label;
    const mic = label === 'mic';
    const captured = active && !mic && label !== 'file'; // those have their own controls
    $('src-idle').hidden = captured;
    $('src-active').hidden = !captured;
    $('btn-mic').hidden = mic;
    $('btn-mic-stop').hidden = !mic;
    $('src-label').textContent = t(active ? srcLabels[label] : 'srcIdle');
    $('src-label').classList.toggle('pill-live', captured || mic || (active && files.playing));
    if (!active) $('host-meter').style.transform = 'scaleX(0)';
  };
  session.addEventListener('capture', renderSource);

  const micEcho = $('chk-mic-echo');
  micEcho.checked = store.get('removeListeners', true);
  session.setEchoRemoval(micEcho.checked);

  let srcError = null;
  const renderSrcError = () => {
    $('src-error').hidden = !srcError;
    if (srcError) $('src-error').textContent = t(srcError.key) + (srcError.detail ? ` ${srcError.detail}` : '');
  };
  const startCapture = async (mode, element) => {
    srcError = null;
    renderSrcError();
    try {
      const started = session.startCapture(mode, { suppressLocalPlayback: syncHere.checked, element });
      // Nothing to wait for here, so local playback starts inside the tap: iOS requires it.
      if ((mode === 'file' || mode === 'test') && syncHere.checked) session.setMonitor(true).catch((e) => console.warn(e));
      await started;
    } catch (e) {
      console.warn(e);
      const key = e.code === 'denied' ? (mode === 'mic' ? 'calErrMic' : 'errDenied') : e.code === 'no-audio' ? 'errNoAudio' : 'errFailed';
      srcError = { key, detail: key === 'errFailed' ? e.cause?.message : null };
      renderSrcError();
      applyMonitor();
    }
    renderSource();
  };
  // "Play here in sync": the shared tab is muted on this computer and the stream plays
  // here through the same delay as on the listeners, so the host sounds with everyone.
  const syncHere = $('chk-sync-here');
  syncHere.checked = store.get('syncHere', true);
  const syncWarning = () => {
    const c = session.capture;
    if (!syncHere.checked || !c) return null;
    if (c.label === 'screen' || c.label === 'window') return 'syncHereScreen';
    if (c.label === 'tab' && !c.suppressed) return 'syncHereUnsupported';
    return null;
  };
  const renderSyncWarning = () => {
    const key = syncWarning();
    $('sync-here-warning').hidden = !key;
    if (key) $('sync-here-warning').textContent = t(key);
  };
  // Local playback only when the original is silent here (muted tab) or there is none
  // (files, test signal); otherwise this device would play everything twice, and a
  // microphone would howl.
  const applyMonitor = async () => {
    const c = session.capture;
    try {
      await session.setMonitor(syncHere.checked && !!c && (c.label === 'file' || c.label === 'test' || c.suppressed));
    } catch (e) {
      console.warn(e);
    }
    renderSyncWarning();
  };
  session.addEventListener('capture', applyMonitor);
  syncHere.onchange = async () => {
    store.set('syncHere', syncHere.checked);
    const c = session.capture;
    // Chrome fixes a tab's local muting when capture starts: pick the tab again to change it.
    if (c?.label === 'tab' && c.suppressed !== syncHere.checked) {
      await startCapture('display');
      if (session.capture === c) {
        // Picker cancelled: the running capture keeps its setting, show that.
        syncHere.checked = c.suppressed;
        store.set('syncHere', syncHere.checked);
      }
    }
    applyMonitor();
  };

  // "Show listeners what's playing": the name is read off the captured tab.
  const shareTrack = $('chk-share-track');
  shareTrack.checked = store.get('shareTrack', true);
  session.setShareTrack(shareTrack.checked);
  const renderTrack = () => {
    const c = session.capture;
    const track = c?.label === 'file' || c?.titleChanging === 'yes' ? null : c?.nowPlaying;
    const current = $('share-track-current');
    current.hidden = !track;
    current.textContent = track ? [track.title, track.artist].filter(Boolean).join(' · ') : '';
    current.classList.toggle('loading', c?.titleChanging === 'maybe');
    const status = $('share-track-status');
    status.hidden = !shareTrack.checked || c?.label !== 'tab' || !!track;
    status.dataset.i18n = c?.titleNotSeen ? 'shareTrackNotSeen' : 'shareTrackDetecting';
    status.textContent = t(status.dataset.i18n);
    status.classList.toggle('loading', !c?.titleNotSeen);
  };
  session.addEventListener('capture', renderTrack);
  session.addEventListener('nowplaying', renderTrack);
  shareTrack.onchange = () => {
    store.set('shareTrack', shareTrack.checked);
    session.setShareTrack(shareTrack.checked);
    renderTrack();
  };
  renderTrack();

  $('btn-capture').onclick = () => startCapture('display');
  $('btn-test').onclick = () => startCapture('test');
  const startMic = async () => {
    keepAwake();
    $('btn-mic').disabled = true;
    await startCapture('mic');
    $('btn-mic').disabled = false;
  };
  $('btn-mic').onclick = startMic;
  micEcho.onchange = () => {
    store.set('removeListeners', micEcho.checked);
    session.setEchoRemoval(micEcho.checked);
  };
  $('btn-stop').onclick = $('btn-mic-stop').onclick = () => session.stopCapture();

  bindFilesUi({ session, files, code, startCapture, renderSource });
  if (!canCapture) $('src-tab-capture').remove();
  const tabs = [...document.querySelectorAll('[name="src-tab"]')];
  const showTab = (tab) => {
    for (const el of tabs) el.checked = el.value === tab;
    for (const name of ['capture', 'file', 'mic']) $(`src-pane-${name}`).hidden = name !== tab;
    $('option-sync-here').hidden = tab === 'mic'; // never played here, see applyMonitor
    $('option-share-track').hidden = tab === 'mic';
    $('tip-share-track').hidden = tab === 'file'; // it explains reading the name off a tab
  };
  for (const el of tabs) {
    el.onchange = () => {
      store.set('sourceTab', el.value);
      showTab(el.value);
    };
  }
  const lastTab = store.get('sourceTab', null);
  showTab(tabs.some((el) => el.value === lastTab) ? lastTab : tabs[0].value);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !session.capture) return;
    session.resume();
    if (files.playing || session.capture.label === 'mic') keepAwake();
  });

  // Broadcast volume: −40…+10 dB, with a magnet at 0 dB while dragging. Arrow keys move freely.
  const gain = $('host-gain');
  gain.value = store.get('hostGain', HOME_POSITION);
  gain.style.setProperty('--tick', String(HOME_POSITION / FADER_MAX));
  const renderGain = () => {
    const label = dbLabel(faderToDb(Number(gain.value)));
    const text = label === null ? t('off') : ltr(t('decibels', { value: label }));
    $('host-gain-value').textContent = text;
    gain.setAttribute('aria-valuetext', text);
    gain.style.setProperty('--p', String(gain.value / FADER_MAX));
  };
  const applyGain = () => {
    renderGain();
    session.setGain(dbToGain(faderToDb(Number(gain.value))));
  };
  let dragging = false;
  gain.onpointerdown = () => (dragging = true);
  gain.onpointerup = gain.onpointercancel = () => (dragging = false);
  gain.oninput = () => {
    if (dragging) gain.value = snapToHome(Number(gain.value));
    applyGain();
  };
  gain.onchange = () => store.set('hostGain', Number(gain.value));
  applyGain();

  let level = 0;
  session.addEventListener('level', (e) => {
    level = Math.max(e.detail, level * 0.85);
    $('host-meter').style.transform = `scaleX(${Math.min(1, Math.sqrt(level)).toFixed(3)})`;
  });

  // Sync
  const latency = $('latency');
  latency.value = store.get('latency', 300);
  const renderLatency = () => ($('latency-value').textContent = fmtMs(Number(latency.value)));
  const applyLatency = () => {
    renderLatency();
    session.setLatency(Number(latency.value));
  };
  latency.oninput = applyLatency;
  latency.onchange = () => store.set('latency', Number(latency.value));
  applyLatency();
  $('btn-beep').onclick = () => session.beep();

  // Auto calibration: status is kept as data so it re-renders in another language.
  let cal = null; // { key, vars } while running or on error, { result } when done
  const signed = (v) => ms(v, 0, v > 0 ? '+' : '');
  const renderCal = () => {
    const el = $('calibrate-status');
    el.hidden = !cal;
    if (!cal) return;
    if (!cal.result) {
      el.textContent = t(cal.key, cal.vars);
      return;
    }
    const heard = cal.result.devices.filter((d) => d.trimMs !== null);
    const missed = cal.result.devices.filter((d) => d.trimMs === null);
    if (!heard.length) {
      el.textContent = t('calNothingHeard');
      return;
    }
    const parts = [t('calDone', { list: heard.map((d) => `${d.name} ${signed(Math.round(d.trimMs))}`).join(', ') })];
    if (missed.length) parts.push(t('calNotHeard', { names: missed.map((d) => d.name).join(', ') }));
    if (!cal.result.hostHeard) parts.push(t('calHostNotHeard'));
    el.textContent = parts.join(' ');
  };
  $('btn-calibrate').onclick = async () => {
    const btn = $('btn-calibrate');
    btn.disabled = true;
    cal = { key: 'calStarting' };
    renderCal();
    try {
      const result = await session.calibrate((left) => {
        cal = { key: 'calRunning', vars: { seconds: Math.ceil(left / 1000) } };
        renderCal();
      });
      cal = result ? { result } : { key: 'calNoDevices' };
    } catch (e) {
      console.warn(e);
      cal = { key: e?.name === 'NotAllowedError' ? 'calErrMic' : 'calErrFailed' };
    }
    btn.disabled = false;
    renderCal();
  };

  // Devices
  const stateKey = {
    new: 'stNew',
    connecting: 'stConnecting',
    connected: 'stConnected',
    ready: 'stReady',
    disconnected: 'stDisconnected',
    failed: 'stFailed',
    closed: 'stClosed',
  };
  // "Make host": the room passes to that device, and this one becomes a listener.
  let handingTo = null;
  let handTimer;
  const handover = (id) => {
    handingTo = id;
    session.handover(id);
    renderDevices();
    // No answer (the device just left): let it be tried again.
    clearTimeout(handTimer);
    handTimer = setTimeout(() => {
      handingTo = null;
      renderDevices();
    }, 6000);
  };
  session.addEventListener('handover', () => {
    session.close();
    files.close();
    moveIdentity(code, 'host', 'listener');
    location.replace(`./?room=${code}`);
  });

  // Rows are kept and updated in place: the list redraws with every stats message, and a
  // button replaced between press and release would never get its click.
  const rows = new Map();
  const deviceRow = (p) => {
    const li = document.createElement('li');
    li.className = 'device';
    li.innerHTML = `
      <span class="dot"></span>
      <div class="device-main">
        <div class="device-name"></div>
        <div class="device-metrics"></div>
      </div>
      <span class="badge"></span>
      <button class="btn btn-secondary btn-sm device-handover" type="button"></button>`;
    li.querySelector('.device-handover').onclick = () => handover(p.id);
    return li;
  };
  const renderDevices = () => {
    const peers = [...session.peers.values()];
    $('device-count').textContent = String(peers.length);
    $('no-devices').hidden = peers.length > 0;
    for (const [id, li] of rows) {
      if (session.peers.has(id)) continue;
      li.remove();
      rows.delete(id);
    }
    for (const p of peers) {
      let li = rows.get(p.id);
      if (!li) {
        li = deviceRow(p);
        rows.set(p.id, li);
        $('device-list').append(li);
      }
      const s = p.stats;
      const playing = p.state === 'ready' && s?.playing;
      const online = p.state === 'ready' || p.state === 'connected';
      const dot = playing ? 'ok' : online ? 'idle' : p.state === 'failed' ? 'bad' : 'warn';
      const metrics = [];
      if (s?.synced) metrics.push(`${t('clock')} ${ms(s.clockErrorMs, 1, '±')}`);
      if (Number.isFinite(s?.rttMs)) metrics.push(`RTT ${ms(s.rttMs, s.rttMs < 10 ? 1 : 0)}`);
      if (playing) {
        metrics.push(`${t('buffer')} ${ms(s.bufferMs)}`);
        metrics.push(`${t('error')} ${ms(s.errorMs, 1)}`);
        if (s.offsetMs) metrics.push(`${t('trim')} ${ms(s.offsetMs, 0, s.offsetMs > 0 ? '+' : '')}`);
        if (s.underruns) metrics.push(`${t('underruns')} ${s.underruns}`);
      }
      const name = p.name || p.id.slice(0, 6);
      li.querySelector('.dot').className = `dot dot-${dot}`;
      li.querySelector('.device-name').textContent = name;
      li.querySelector('.device-metrics').textContent = metrics.join(' · ') || t(playing ? 'stPlaying' : stateKey[p.state] ?? 'stNew');
      li.querySelector('.badge').textContent = p.codec ?? '';
      li.querySelector('.badge').hidden = !p.codec;
      const btn = li.querySelector('.device-handover');
      btn.hidden = !online;
      btn.disabled = !!handingTo;
      btn.textContent = t(handingTo === p.id ? 'makingHost' : 'makeHost');
      btn.title = t('makeHostHint', { name });
    }
  };
  let renderQueued = false;
  session.addEventListener('peers', () => {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      renderDevices();
    });
  });
  renderDevices();
  renderSource();
  onLang(() => {
    renderDevices();
    renderSource();
    renderSrcError();
    renderSyncWarning();
    renderLatency();
    renderGain();
    renderCal();
  });

  window.audiosync = { session }; // handle for debugging from the console
  await session.start();
  window.addEventListener('pagehide', () => session.close());
}

// The "File" tab: the host's own files, played to everyone. Needs no screen capture, so
// phones can host too.
function bindFilesUi({ session, files, code, startCapture, renderSource }) {
  const fromFiles = () => session.capture?.label === 'file';
  let starting = false;
  // Call from a tap: everything that makes sound has to be created inside it.
  const play = async (i) => {
    files.play(i);
    keepAwake();
    if (starting) return;
    if (fromFiles()) return session.resume();
    starting = true;
    try {
      await startCapture('file', files.open());
      if (fromFiles()) await session.capture.flowing;
      if (fromFiles()) files.start();
      else {
        files.pause();
        files.close();
      }
    } finally {
      starting = false;
    }
  };
  // Another source took over: stop, and remember the place.
  session.addEventListener('capture', () => {
    if (fromFiles() || !files.element || starting) return;
    files.pause();
    files.close();
  });

  const position = $('file-position');
  let seeking = false;
  const renderTime = () => {
    position.max = files.duration || 1;
    position.disabled = !files.duration;
    if (!seeking) position.value = files.position;
    $('file-time').textContent = formatTime(seeking ? position.value : files.position);
    $('file-duration').textContent = files.duration ? formatTime(files.duration) : '–';
  };
  position.oninput = () => {
    seeking = true;
    $('file-time').textContent = formatTime(position.value);
  };
  position.onchange = () => {
    seeking = false;
    files.seek(Number(position.value));
  };

  const row = (f, i) => {
    const li = document.createElement('li');
    if (i === files.index) li.setAttribute('aria-current', 'true');
    li.innerHTML = `
      <button class="file-pick" type="button"><span dir="auto"></span><span class="error-text" hidden></span></button>
      <button class="file-remove" type="button"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button>`;
    const [pick, remove] = li.querySelectorAll('button');
    const [name, error] = pick.querySelectorAll('span');
    name.textContent = f.name;
    error.textContent = t('fileBad');
    error.hidden = !f.failed;
    pick.onclick = () => play(i);
    remove.title = t('fileRemove');
    remove.setAttribute('aria-label', `${t('fileRemove')}: ${f.name}`);
    remove.onclick = () => {
      files.remove(i);
      if (!files.files.length && fromFiles()) session.stopCapture();
    };
    return li;
  };
  const render = () => {
    const { current, index, playing } = files;
    $('file-player').hidden = !current;
    $('file-name').textContent = current?.name ?? '';
    const btn = $('btn-file-play');
    btn.classList.toggle('playing', playing);
    btn.title = t(playing ? 'filePause' : 'filePlay');
    btn.setAttribute('aria-label', btn.title);
    $('btn-file-next').disabled = index >= files.files.length - 1;
    $('btn-files').textContent = t(current ? 'fileAdd' : 'filePick');
    $('btn-files').classList.toggle('btn-primary', !current);
    $('btn-files').classList.toggle('btn-secondary', !!current);
    $('file-list').hidden = !current;
    const focused = $('file-list').contains(document.activeElement) && document.activeElement.className;
    $('file-list').replaceChildren(...files.files.map(row));
    if (focused) $('file-list').querySelector(`[aria-current] .${focused}`)?.focus();
    renderTime();
    renderSource();
    setNowPlaying(code, current && fromFiles() ? { title: current.name, artist: code } : null);
    if (fromFiles()) session.capture.setTrack(current ? { title: current.name } : null);
    if ('mediaSession' in navigator && fromFiles()) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
  };
  files.addEventListener('change', render);
  files.addEventListener('time', renderTime);
  session.addEventListener('capture', render);
  onLang(render);
  render();

  $('btn-files').onclick = () => $('file-input').click();
  $('file-input').onchange = (e) => {
    files.add(e.target.files);
    e.target.value = ''; // picking the same file again should work
  };
  $('btn-file-play').onclick = () => (files.playing ? files.pause() : play());
  $('btn-file-prev').onclick = () => files.previous();
  $('btn-file-next').onclick = () => files.next();

  // Lock screen, notification and headset buttons.
  const media = {
    play: () => files.current && play(),
    pause: () => files.pause(),
    previoustrack: () => files.previous(),
    nexttrack: () => files.next(),
  };
  for (const [action, fn] of Object.entries(media)) {
    try {
      navigator.mediaSession?.setActionHandler(action, () => fromFiles() && fn());
    } catch {
      // action not supported
    }
  }
}

// ---------------------------------------------------------------- listener

async function listen(code) {
  show('listen');
  $('listen-code').textContent = code;
  if (!window.isSecureContext) return fail('insecure');
  if (typeof AudioWorkletNode === 'undefined' || typeof RTCPeerConnection === 'undefined') return fail('unsupportedListen');

  const cfgPromise = loadConfig();
  $('name-input').value = deviceName();
  $('listen-start').hidden = false;
  $('listen-live').hidden = true;

  $('btn-listen').onclick = async () => {
    const name = $('name-input').value.trim().slice(0, 40) || deviceName();
    store.set('name', name);
    const player = new Player({ offsetMs: store.get(OFFSET_KEY, 0), volume: store.get('volume', 1) });
    try {
      await player.init(); // inside the tap: unlocks audio
    } catch (e) {
      console.warn(e);
      return fail('unsupportedListen');
    }
    keepAwake();
    setNowPlaying(code);
    $('listen-start').hidden = true;
    $('listen-live').hidden = false;
    const cfg = await cfgPromise;
    const session = new ListenerSession({ room: code, iceServers: cfg.iceServers, name, player });
    bindServerStatus(session);
    session.addEventListener('fatal', (e) => {
      session.close();
      player.close();
      fail(e.detail.code === 'room-full' ? 'fatalRoomFull' : 'fatalIdTaken');
    });
    // The host handed the room to this device: come back as the host, under the same peer id.
    session.addEventListener('promoted', () => {
      session.close();
      player.close();
      moveIdentity(code, 'listener', 'host');
      location.replace(`./?host=${code}`);
    });
    bindListenerUi(session, player, code);
    window.audiosync = { session, player }; // handle for debugging from the console
    await session.start();
    window.addEventListener('pagehide', () => {
      session.close();
      player.close();
    });
  };
}

function bindListenerUi(session, player, code) {
  const stateText = {
    connecting: 'lsConnecting',
    'waiting-host': 'lsWaitingHost',
    'connecting-host': 'lsConnectingHost',
    connected: 'lsConnected',
    playing: 'lsPlaying',
  };
  const renderState = () => {
    $('listen-state').textContent = t(stateText[session.state]);
    $('listen-state').classList.toggle('pill-live', session.state === 'playing');
    $('listen-orb').classList.toggle('playing', session.state === 'playing');
  };
  session.addEventListener('state', renderState);
  renderState();
  onLang(renderState);

  let shownTrack = null;
  const renderTrack = () => {
    const track = trackInfo(session.config?.nowPlaying);
    if (track?.title === shownTrack?.title && track?.artist === shownTrack?.artist) return;
    shownTrack = track;
    $('listen-track').hidden = !track;
    $('track-title').textContent = track?.title ?? '';
    $('track-artist').textContent = track?.artist ?? '';
    setNowPlaying(code, track);
  };
  session.addEventListener('config', renderTrack);
  session.addEventListener('state', renderTrack); // the host leaving clears the config

  const renderAudioState = () => {
    $('btn-resume').hidden = player.state === 'running';
  };
  player.addEventListener('statechange', renderAudioState);
  $('btn-resume').onclick = async () => {
    await player.resume();
    renderAudioState();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      player.resume()?.catch(() => {});
      keepAwake();
    }
  });
  renderAudioState();

  // Volume
  const vol = $('volume');
  vol.value = Math.round(player.volume * 100);
  const applyVol = () => {
    $('volume-value').textContent = ltr(`${vol.value}%`);
    player.setVolume(Number(vol.value) / 100);
  };
  vol.oninput = applyVol;
  vol.onchange = () => store.set('volume', Number(vol.value) / 100);
  applyVol();

  // Per-device trim
  const off = $('offset');
  const setOffset = (v) => {
    v = Math.max(-500, Math.min(500, Math.round(v)));
    off.value = v;
    player.offsetMs = v;
    $('offset-value').textContent = ms(v, 0, v > 0 ? '+' : '');
    store.set(OFFSET_KEY, v);
  };
  off.oninput = () => setOffset(Number(off.value));
  for (const b of document.querySelectorAll('[data-nudge]')) {
    b.onclick = () => {
      const d = Number(b.dataset.nudge);
      setOffset(d === 0 ? 0 : player.offsetMs + d);
    };
  }
  setOffset(player.offsetMs);
  onLang(() => setOffset(player.offsetMs));
  session.addEventListener('trim', (e) => setOffset(e.detail));

  // Name
  const nameLive = $('name-live');
  nameLive.value = session.name;
  nameLive.onchange = () => {
    const name = nameLive.value.trim().slice(0, 40);
    if (!name) return;
    store.set('name', name);
    session.setName(name);
  };

  // Level meter & stats
  let level = 0;
  player.addEventListener('stats', (e) => {
    level = Math.max(e.detail.peak, level * 0.7);
    $('listen-meter').style.transform = `scaleX(${Math.min(1, Math.sqrt(level)).toFixed(3)})`;
  });
  session.addEventListener('stats', (e) => {
    const s = e.detail;
    $('st-clock').textContent = s.synced ? ms(s.clockErrorMs, 1, '±') : '—';
    $('st-rtt').textContent = fmtMs(s.rttMs, s.rttMs < 10 ? 1 : 0);
    $('st-buffer').textContent = s.playing ? fmtMs(s.bufferMs) : '—';
    $('st-error').textContent = s.playing ? fmtMs(s.errorMs, 1) : '—';
    $('st-latency').textContent = fmtMs(s.outputLatencyMs);
  });
  session.addEventListener('config', (e) => {
    $('st-codec').textContent = e.detail.codec ?? '—';
  });
}

// ---------------------------------------------------------------- routing

/**
 * Touch screens have no hover, and iOS keeps a tapped control "hovered" until something else
 * is tapped: a tap shows the control's hint for a moment instead.
 */
function bindTouchTips() {
  let open = null;
  let timer;
  const close = () => {
    open?.classList.remove('tip-open');
    open = null;
    clearTimeout(timer);
  };
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (e.pointerType === 'mouse') return;
      const box = e.target.closest?.('.has-tip');
      const again = box === open;
      close();
      if (!box || again) return;
      open = box;
      box.classList.add('tip-open');
      timer = setTimeout(close, 4000);
    },
    { passive: true },
  );
  document.addEventListener('scroll', close, { passive: true, capture: true });
}

function route() {
  const q = new URLSearchParams(location.search);
  const room = (q.get('room') ?? '').toUpperCase();
  const hostRoom = (q.get('host') ?? '').toUpperCase();
  if (ROOM_RE.test(hostRoom)) host(hostRoom);
  else if (ROOM_RE.test(room)) listen(room);
  else home();
}

window.addEventListener('popstate', () => location.reload());
await initLanguage();
initSettings();
showVersion();
bindTouchTips();
route();
