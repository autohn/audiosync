// End-to-end sync measurement in headless Chrome.
//
// Starts the server, opens a host playing the test click track and two listeners
// (one forced onto PCM by hiding WebCodecs, one on Opus), records when each listener
// actually renders every click and compares with when the host says it should sound.
// All tabs share one machine clock, so performance.timeOrigin gives the ground truth.
//
//   npm i --no-save puppeteer-core && npm run measure [-- seconds]
//   CHROME_PATH=/path/to/chrome npm run measure
//   MEASURE_URL=https://auto.hn/as npm run measure
import http from 'node:http';
import fs from 'node:fs';
import { createApp } from '../server/server.js';

let puppeteer;
try {
  puppeteer = (await import('puppeteer-core')).default;
} catch {
  console.error('Needs puppeteer-core: npm i --no-save puppeteer-core');
  process.exit(1);
}

const chrome =
  process.env.CHROME_PATH ??
  [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].find((p) => fs.existsSync(p));
if (!chrome) {
  console.error('Chrome not found: set CHROME_PATH');
  process.exit(1);
}

const seconds = Number(process.argv[2] ?? 15);
// MEASURE_URL tests a running deployment instead (e.g. the Worker, or https://auto.hn/as).
let hub = null;
let server = null;
let base = process.env.MEASURE_URL?.replace(/\/+$/, '');
if (!base) {
  const app = createApp();
  hub = app.hub;
  server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://localhost:${server.address().port}`;
}
const room = `M${Math.floor(Math.random() * 90000 + 10000)}`;

const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: 'new',
  args: ['--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];

async function open(url, tag, { noOpus = false } = {}) {
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(`${tag}: ${e.message}`));
  if (noOpus) await page.evaluateOnNewDocument(() => delete window.AudioDecoder);
  await page.goto(url);
  await page.bringToFront();
  return page;
}

const RECORDER = `
class OnsetRecorder extends AudioWorkletProcessor {
  constructor() { super(); this.last = -1e9; }
  process(inputs) {
    const x = inputs[0][0];
    if (x) for (let i = 0; i < x.length; i++) {
      const f = currentFrame + i;
      if (Math.abs(x[i]) > 0.3 && f - this.last > sampleRate * 0.2) { this.last = f; this.port.postMessage(f); }
    }
    return true;
  }
}
registerProcessor('onset-recorder', OnsetRecorder);`;

try {
  const host = await open(`${base}/?host=${room}`, 'host');
  // buttons are wired once /api/config has answered, which takes longer over the network
  await host.waitForFunction(() => window.audiosync?.session);
  await host.click('#btn-test');
  const listeners = [];
  for (const [tag, opts] of [
    ['opus', {}],
    ['pcm', { noOpus: true }],
  ]) {
    const page = await open(`${base}/?room=${room}`, tag, opts);
    await page.click('#btn-listen');
    listeners.push({ tag, page });
  }
  await sleep(4000);
  for (const { page } of listeners) {
    await page.evaluate(async (src) => {
      const { player } = window.audiosync;
      await player.ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      const rec = new AudioWorkletNode(player.ctx, 'onset-recorder');
      player.gain.connect(rec);
      window.onsets = [];
      rec.port.onmessage = (e) => window.onsets.push(performance.timeOrigin + player.clock.perfAt(e.data / player.ctx.sampleRate));
    }, RECORDER);
  }
  await sleep(seconds * 1000);

  // Clicks fall on every 24000th host frame; each should be heard at hostTime + latency.
  const expected = await host.evaluate(() => {
    const s = window.audiosync.session;
    const now = s.capture.ctx.currentTime * 48000;
    const out = [];
    for (let f = Math.floor((now - 48000 * 60) / 24000) * 24000; f < now + 96000; f += 24000) {
      out.push(performance.timeOrigin + s.capture.hostTimeOf(f) + s.latencyMs);
    }
    return { clicks: out, origin: performance.timeOrigin };
  });

  console.log(`\nroom ${room}, ${seconds}s of audio\n`);
  for (const { tag, page } of listeners) {
    const r = await page.evaluate(() => ({
      origin: performance.timeOrigin,
      onsets: window.onsets,
      offset: window.audiosync.session.clockSync.offsetAt(performance.now()),
      stats: window.audiosync.session.lastStats,
      codec: window.audiosync.session.config?.codec,
    }));
    const clockErr = r.offset - (r.origin - expected.origin);
    const errs = r.onsets.map((t) => {
      const nearest = expected.clicks.reduce((a, c) => (Math.abs(c - t) < Math.abs(a - t) ? c : a), Infinity);
      return t - nearest;
    });
    const worst = Math.max(...errs.map(Math.abs));
    const mean = errs.reduce((a, b) => a + b, 0) / errs.length;
    console.log(
      `${tag.padEnd(5)} codec=${r.codec}  clock error ${clockErr.toFixed(3)} ms  ` +
        `click timing: mean ${mean.toFixed(3)} ms, worst ${worst.toFixed(3)} ms over ${errs.length} clicks  ` +
        `underruns=${r.stats.underruns} resyncs=${r.stats.resyncs}`,
    );
  }
  if (errors.length) console.log('\npage errors:', errors);
} finally {
  await browser.close();
  hub?.close();
  server?.closeAllConnections();
  server?.close();
}
