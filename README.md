<img src="assets/icon.svg" width="64" height="64" alt="">

# AudioSync

AudioSync plays live tab or system audio, your own files or a microphone in sync across phones and computers using WebRTC, Web Audio and a small Node.js or Cloudflare signaling server.

[Try AudioSync](https://auto.hn/as/) · [Документация на русском](README.ru.md)

## Getting Started

Use Node.js 18+ and npm. Local playback and tests need no package installation or build step.

```bash
# Clone the repository
git clone https://github.com/autohn/audiosync.git

# Enter the project
cd audiosync

# Run the tests
npm test

# Start the local server
npm start
```

1. On the host computer, open [localhost:8080](http://localhost:8080) in desktop Chrome or Edge and select **Create room**.
2. Select **Test signal** for a quick check, or **Capture audio** and share a browser tab with audio enabled. Tab capture lets the host play along with the listeners. With screen capture, the computer may play ahead of them.
3. On a phone on the same network, scan the QR code and tap **Start listening**. The server generates a self-signed HTTPS certificate in `.cert/`. Verify the address against the terminal output before accepting a certificate warning.

A phone can host too: select **Create room** on the phone and use the **File** or **Microphone** tab under **Audio source**. Only capturing a tab or the screen needs a desktop browser. Files stay on the host and reach listeners as live audio, so keep the host's page open while they play. A quiet microphone is raised automatically, by up to 30 dB. If listeners' speakers are in the same room, **Remove the listeners' speakers** (on by default) subtracts what they play from the microphone, so it doesn't come back around and howl. It needs a few seconds of sound to adjust; turn it off for music played into the microphone.

To pass the room on, select **Make host** next to a device in the host's **Devices** list. That device becomes the host, keeps the same room code and link, and picks its own audio source. The old host becomes a listener and taps **Start listening** to hear the new host.

**Show listeners what's playing** is on by default: share a tab with YouTube, YouTube Music, Spotify or a similar player and listeners see the track name. See [how the title is read](#how-the-title-is-read).

Use a trusted network. The server listens on all interfaces by default and anyone with the room code can join. For a single-computer trial, set `HOST=127.0.0.1` and `HTTPS_PORT=0` and open a second tab on localhost.

## How synchronization works

When you run `npm start`, Node serves the app and exchanges WebRTC connection details over server-sent events and HTTP POST.

1. The host timestamps short audio blocks and sends them to each listener over a WebRTC data channel using Opus or 16-bit PCM.
2. Listeners estimate clock offset and drift from repeated round trips. Each schedules the same audio against the host clock with a shared playback delay.
3. An AudioWorklet adjusts playback speed as clocks drift. For speakers with extra output latency, use manual trim or let the host microphone measure calibration tones.

When you run `npm run dev:worker`, Wrangler starts the Cloudflare version locally. The browser reads `/api/config` and connects over WebSocket to a Durable Object for each room. To publish your own instance, review the Worker name in `wrangler.jsonc`, run `npx wrangler login`, then `npm run deploy`.

Neither signaling server carries audio. A TURN server can relay WebRTC traffic when peers cannot connect directly. **Everything in `ICE_SERVERS` is exposed through `/api/config`.** Never put long-lived credentials there or commit them to Git.

## How the title is read

A web page can't read another tab's title or media player, so the host reads the name off the captured picture. This happens in the browser. Only the text is sent to listeners.

1. `title-reader.js` recognizes the words with [Tesseract.js](https://github.com/naptha/tesseract.js). The first use downloads about 7 MB from jsDelivr, up to 16 MB if other languages are tried, and the browser caches it.
2. `title-layout.js` finds the title by layout, not by site: next to the elapsed time and duration in a bottom player bar, or under the video at the page's left margin.
3. The title line is read again, enlarged. If the host's browser languages don't fit, other language models are tried.
4. `now-playing.js` accepts a title after two equal readings. If the title is out of sight and the audio pauses, the name is cleared.

The title must be visible in the tab. Full-screen video, players with another layout and captured screens or windows show no name.

With the option off, nothing is read or downloaded, and the tab is captured at 640×360 instead of 1920×1200.

## Project structure

```text
public/
  index.html             # Room controls and settings
  styles.css             # Layout and theme tokens
  js/
    app.js               # UI and session lifecycle
    host.js              # Capture and per-listener connections
    listener.js          # Clock probes and incoming packets
    file-player.js       # The host's own files, one after another
    clock.js             # Clock offset and drift estimation
    player.js            # Playback scheduling
    fader.js             # Host volume scale in dB
    calibration.js       # Microphone timing analysis
    now-playing.js       # Follows the title as tracks change
    title-layout.js      # Finds the title among the words on the page
    title-reader.js      # Text recognition (Tesseract)
    locales/             # Translations for 15 languages
  worklets/              # Audio capture, echo removal and playback processors
server/                  # Node HTTP, HTTPS and signaling
worker/index.js          # Cloudflare Worker and room state
wrangler.jsonc           # Worker bindings and static assets
scripts/measure-sync.mjs # Headless Chrome timing check
test/                    # Node test suite
```

## Customizing

- Set `PORT` (8080), `HTTPS_PORT` (8443) and `HOST` (0.0.0.0) in the Node process environment. Set `HTTPS_PORT=0` behind a TLS proxy.
- Supply `ICE_SERVERS` as a JSON array of RTCIceServer objects in the Node environment or Worker settings. The default uses Google STUN.
- Edit `public/js/locales/en.js` and the other locales together. Run `npm test` to check keys and placeholders.
- Change built-in palettes in `public/js/theme-presets.js`. See the [palette credits](README.ru.md#languages-and-themes). Imported themes may load Google Fonts.
- To measure rendering in two browser tabs, run `npm install --no-save puppeteer-core` and run `npm run measure`. Set `CHROME_PATH` if Chrome is outside the standard locations. This measures browser timing only. Physical speakers add their own delay.
