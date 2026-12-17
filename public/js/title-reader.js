// Reads what is playing off the picture of the captured tab, on this computer: pictures never
// leave it. Text recognition is Tesseract (about 8 MB, loaded on first use and then cached).
import { findInBar, findUnderVideo, groupLines } from './title-layout.js';

const TESSERACT = 'https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/tesseract.esm.min.js';
// Browser language → recognition model. English is always on.
const MODELS = {
  ar: 'ara', be: 'bel', bg: 'bul', cs: 'ces', da: 'dan', de: 'deu', el: 'ell', es: 'spa', fi: 'fin', fr: 'fra',
  he: 'heb', hi: 'hin', hu: 'hun', hy: 'hye', it: 'ita', ja: 'jpn', ka: 'kat', kk: 'kaz', ko: 'kor', nl: 'nld',
  no: 'nor', pl: 'pol', pt: 'por', ro: 'ron', ru: 'rus', sr: 'srp', sv: 'swe', th: 'tha', tr: 'tur', uk: 'ukr',
  vi: 'vie', zh: 'chi_sim',
};
// Tried in turn when a title reads badly with the browser's own languages.
const OTHERS = ['deu', 'fra', 'tur', 'rus', 'jpn', 'kor', 'chi_tra'];
const SURE = 85;
const QUIET = { debug_file: '/dev/null' }; // the models print warnings about their own settings

export function modelsFor(languages) {
  const own = languages.map((l) => MODELS[l.slice(0, 2).toLowerCase()]).filter(Boolean);
  return ['eng', ...new Set(own)].slice(0, 3);
}

export class TitleReader {
  constructor({ languages = navigator.languages, loadTesseract = () => import(TESSERACT), workerOptions = {} } = {}) {
    this.models = modelsFor(languages);
    this.loadTesseract = loadTesseract;
    this.workerOptions = workerOptions;
    this.main = null;
    this.spare = null; // for other languages: switches models instead of keeping many in memory
  }

  #worker(slot, models) {
    if (!this[slot]) {
      const starting = this.loadTesseract().then((m) => (m.default ?? m).createWorker(models, 1, this.workerOptions, QUIET));
      starting.catch(() => (this[slot] = null)); // offline: try again next time
      this[slot] = starting;
    }
    return this[slot];
  }

  async #recognize(worker, canvas, mode) {
    await worker.setParameters({ tessedit_pageseg_mode: mode });
    const { data } = await worker.recognize(await canvas.convertToBlob(), {}, { blocks: true });
    const lines = (data.blocks ?? []).flatMap((b) => b.paragraphs).flatMap((p) => p.lines);
    return { text: tidy(data.text), confidence: data.confidence, words: lines.flatMap((l) => l.words) };
  }

  /**
   * @param {ImageBitmap | VideoFrame | OffscreenCanvas} frame
   * @returns {Promise<{ title, artist, box } | null>} `box` is where the title is in the frame.
   */
  async read(frame) {
    const size = { width: frame.displayWidth ?? frame.width, height: frame.displayHeight ?? frame.height };
    const { width: w, height: h } = size;
    const low = await this.#words(frame, { x0: 0, y0: h * 0.84, x1: w, y1: h }, w);
    const bar = findInBar(groupLines(low), size);
    if (bar) return this.#track(frame, { title: [bar.title], artist: bar.artist }, size, 1.2);

    const page = await this.#words(frame, { x0: 0, y0: h * 0.35, x1: w * 0.72, y1: h }, w);
    // Each pass misses some words. Only boxes matter here, so words read twice do no harm.
    const found = findUnderVideo([...low, ...page], size);
    for (let match of found.sort((a, b) => b.sure - a.sure).slice(0, 4)) {
      if (!match.sure) {
        // Alone, the rows under the title read better than as part of the page.
        const { x0: margin, y1 } = match.title.at(-1);
        const under = await this.#words(frame, { x0: 0, y0: y1 + 1, x1: w * 0.4, y1: Math.min(h, y1 + margin * 5) }, w);
        match = findUnderVideo([...match.title, ...under], size).find((m) => m.sure);
      }
      const track = match && (await this.#track(frame, match, size, 2.5)); // nothing else in the title's row
      if (track) return track;
    }
    return null;
  }

  async #track(frame, found, size, gap) {
    const title = [];
    for (const line of found.title) {
      const text = await this.#line(frame, line, size, gap);
      if (!text || text.confidence < 55) return null;
      title.push(text.text);
    }
    const artist = found.artist && (await this.#line(frame, found.artist, size, 1.2));
    return {
      title: title.join(' '),
      // "Artist • 1.8B views", "Artist ©" (the verified mark)
      artist: artist?.confidence >= 75 ? artist.text.split(/\s+[•·*+«»°,-]\s+/)[0].replace(/[\s&@©®°*|=~<>"-]+$/, '') : '',
      box: {
        x0: found.title[0].x0,
        y0: found.title[0].y0,
        x1: Math.max(...found.title.map((b) => b.x1)),
        y1: found.title.at(-1).y1,
      },
    };
  }

  async #words(frame, area, frameWidth) {
    const scale = Math.max(1, 2600 / frameWidth);
    const worker = await this.#worker('main', this.models);
    const { words } = await this.#recognize(worker, crop(frame, area, scale), '11'); // sparse text
    return words.map(({ text, bbox }) => ({
      text,
      x0: bbox.x0 / scale + area.x0,
      y0: bbox.y0 / scale + area.y0,
      x1: bbox.x1 / scale + area.x0,
      y1: bbox.y1 / scale + area.y0,
    }));
  }

  /** Reads one line again, alone and larger: far more exact than as part of a whole page. */
  async #line(frame, line, size, gap) {
    const image = isolateLine(frame, line, size, gap);
    if (!image) return null;
    const own = await this.#recognize(await this.#worker('main', this.models), image, '7'); // a single line
    let best = own;
    if (own.confidence < SURE && own.confidence > 0) {
      for (const model of OTHERS) {
        if (this.models.includes(model)) continue;
        try {
          const worker = await this.#worker('spare', [model, 'eng']);
          await worker.reinitialize([model, 'eng'], 1, QUIET);
          const other = await this.#recognize(worker, image, '7');
          // The browser's own languages are the likely ones: others must be clearly better.
          if (trust(other) > trust(best) + (best === own ? 5 : 0)) best = other;
        } catch {
          break; // offline
        }
        if (trust(best) >= SURE) break;
      }
    }
    return /[\p{L}\p{N}]/u.test(best.text) ? best : null;
  }
}

/** Confidence, less for the odd symbols that letters of an unknown script turn into. */
function trust({ text, confidence }) {
  return confidence - 5 * (text.match(/[|{}£&#~^=<>\\@]|\p{L}\d|\d\p{L}/gu) ?? []).length;
}

/** Chinese and Japanese are recognized with a space between characters. */
function tidy(text) {
  const CJK = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー\u3000-\u303f]`;
  return text
    .replace(/\s+/g, ' ')
    .replace(new RegExp(`(?<=${CJK}) (?=${CJK})`, 'gu'), '')
    .trim();
}

function crop(frame, { x0, y0, x1, y1 }, scale) {
  const canvas = new OffscreenCanvas(Math.max(1, Math.round((x1 - x0) * scale)), Math.max(1, Math.round((y1 - y0) * scale)));
  const g = canvas.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.drawImage(frame, x0, y0, x1 - x0, y1 - y0, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/**
 * A clean picture of one line, black on white. Recognized boxes are often cut short or swollen
 * by an icon, so the line is followed by its pixels: up and down to blank rows, and right until
 * nothing follows for `gap` line heights. Null when the window cuts the line off.
 */
function isolateLine(frame, line, size, gap) {
  const h = line.y1 - line.y0;
  const area = {
    x0: Math.floor(Math.max(0, line.x0 - h * 5)),
    y0: Math.floor(Math.max(0, line.y0 - h * 0.6)),
    x1: Math.ceil(line.x1 < size.width * 0.72 ? size.width * 0.72 : size.width),
    y1: Math.ceil(Math.min(size.height, line.y1 + h * 0.6)),
  };
  const source = crop(frame, area, 1);
  const { width, height } = source;
  const { data } = source.getContext('2d').getImageData(0, 0, width, height);
  const luma = (x, y) => {
    const i = (y * width + x) * 4;
    return data[i] * 0.3 + data[i + 1] * 0.59 + data[i + 2] * 0.11;
  };
  const known = Math.min(width, Math.ceil(line.x1 - area.x0));
  const from = Math.round(line.x0 - area.x0);
  // The background is the most common shade.
  const shades = new Uint32Array(32);
  for (let y = 0; y < height; y++) for (let x = from; x < known; x++) shades[luma(x, y) >> 3]++;
  const background = shades.indexOf(Math.max(...shades)) * 8 + 4;
  const ink = (x, y) => Math.abs(luma(x, y) - background);
  let top = Math.round((line.y0 + line.y1) / 2 - area.y0);
  let bottom = top;
  const followRows = (x0, x1) => {
    const inRow = (y) => {
      for (let x = x0; x < x1; x++) if (ink(x, y) > 50) return true;
      return false;
    };
    while (top > 0 && inRow(top - 1)) top--;
    while (bottom < height - 1 && inRow(bottom + 1)) bottom++;
  };
  followRows(from, known);
  let tall = bottom - top + 1;
  // The first letters may have been missed as well.
  let start = Math.round(line.x0 - area.x0);
  const inColumn = (x) => {
    for (let y = top; y <= bottom; y++) if (ink(x, y) > 50) return true;
    return false;
  };
  for (let x = start; x >= 0 && start - x < tall * 0.7; x--) if (inColumn(x)) start = x;
  start = Math.max(0, start - 1);
  let end = known;
  let strongest = 1;
  for (let x = start; x < width && x - end < tall * gap; x++) {
    for (let y = top; y <= bottom; y++) {
      const v = ink(x, y);
      strongest = Math.max(strongest, v);
      if (v > 50 && x > end) end = x;
    }
  }
  // Words found only now may reach lower: without this "Creep" loses its tails and reads "Creen".
  followRows(start, end + 1);
  if (area.y0 + bottom >= size.height - 1) return null; // cut off by the edge of the window
  tall = bottom - top + 1;

  const text = new ImageData(Math.min(width, end + 2) - start, tall);
  for (let y = 0; y < text.height; y++) {
    for (let x = 0; x < text.width; x++) {
      const i = (y * text.width + x) * 4;
      text.data[i] = text.data[i + 1] = text.data[i + 2] = 255 - (ink(x + start, y + top) / strongest) * 255;
      text.data[i + 3] = 255;
    }
  }
  const clean = new OffscreenCanvas(text.width, text.height);
  clean.getContext('2d').putImageData(text, 0, 0);
  const scale = 40 / tall;
  const margin = 20;
  const canvas = new OffscreenCanvas(Math.ceil(text.width * scale) + margin * 2, 40 + margin * 2);
  const g = canvas.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.imageSmoothingQuality = 'high';
  g.drawImage(clean, margin, margin, text.width * scale, 40);
  return canvas;
}
