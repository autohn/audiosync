// Runs the title reader off the page's main thread, which carries the audio, and which Chrome
// slows down while the page is in the background.
import { TitleReader } from './title-reader.js';

const reader = new TitleReader();

self.onmessage = async ({ data: { id, frame } }) => {
  try {
    self.postMessage({ id, track: await reader.read(frame) });
  } catch (e) {
    self.postMessage({ id, error: String(e?.message ?? e) });
  } finally {
    frame.close();
  }
};
