// Finds the now-playing title among the words read off a captured tab. No site is matched by
// name: both rules describe how players lay text out, at any window size, theme or language.
// Boxes are { x0, y0, x1, y1 } in frame pixels.

const height = (b) => b.y1 - b.y0;
const middle = (b) => (b.y0 + b.y1) / 2;
const sameRow = (a, b) => Math.abs(middle(a) - middle(b)) < Math.max(height(a), height(b)) * 0.45;
const median = (list) => list.sort((a, b) => a - b)[list.length >> 1];

/** Joins words ({ text, ...box }) into lines; a wide gap starts another line (a column). */
export function groupLines(words) {
  const lines = [];
  for (const w of [...words].sort((a, b) => a.x0 - b.x0)) {
    const line = lines.findLast((l) => {
      const h = Math.max(height(l), height(w));
      return sameRow(l, w) && w.x0 - l.x1 < h * 0.8 && Math.min(height(l), height(w)) > h * 0.45;
    });
    if (!line) {
      lines.push({ ...w, words: [w] });
      continue;
    }
    line.words.push(w);
    line.text += ` ${w.text}`;
    line.x1 = Math.max(line.x1, w.x1);
    // Median: one misread icon must not swell the line.
    line.y0 = median(line.words.map((x) => x.y0));
    line.y1 = median(line.words.map((x) => x.y1));
  }
  // Icons are read as stray punctuation.
  return lines
    .filter((l) => /[\p{L}\p{N}]/u.test(l.text))
    .map(({ text, x0, y0, x1, y1 }) => ({ text, x0, y0, x1, y1 }))
    .sort((a, b) => a.y0 - b.y0);
}

const TIME = String.raw`(?:\d{1,2}[:.])?\d{1,2}[:.]\d{2}`;
const ONE_TIME = new RegExp(`^-?${TIME}$`);
// With the slash it is clearly a time even when small colons were not read: "005/334".
const BOTH_TIMES = /(?:\d{1,2}[:.]?)?\d{1,2}[:.]?\d{2}\s*[/|]\s*(?:\d{1,2}[:.]?)?\d{1,2}[:.]?\d{2}/;

/**
 * Player bar (Spotify, YouTube Music…): elapsed time and duration in one row along the bottom
 * edge, and next to them the title and artist stacked with a common left edge.
 * @returns {{ title: Box, artist: Box } | null}
 */
export function findInBar(lines, size) {
  const low = lines.filter((l) => l.y0 > size.height * 0.84);
  const times = low.filter((l) => ONE_TIME.test(l.text) || BOTH_TIMES.test(l.text));
  const anchor =
    times.find((l) => BOTH_TIMES.test(l.text)) ?? times.find((a) => times.some((b) => b !== a && sameRow(a, b)));
  if (!anchor) return null;
  const unit = height(anchor);
  const texts = low.filter((l) => !times.includes(l) && Math.abs(middle(l) - middle(anchor)) < unit * 5);
  let best = null;
  for (const title of texts) {
    for (const artist of texts) {
      const step = middle(artist) - middle(title);
      if (Math.abs(title.x0 - artist.x0) > unit || step < unit || step > unit * 3) continue;
      const width = Math.max(title.x1, artist.x1) - title.x0;
      if (!best || width > best.width) best = { width, title, artist };
    }
  }
  return best && { title: best.title, artist: best.artist };
}

// Width of the channel picture, in margins: lettering on it is not a second line of the title.
const AVATAR = 2.5;
const COMMENTS = /^(\p{L}+:?\s*)?\(?\d[\d\s.,]*\p{L}*\)?$/u; // "1,234 Comments"

/**
 * Video page (YouTube): the title, one or two lines, starts at the page's left margin right
 * under the video, and the channel name below is indented by its avatar. The margin serves as
 * the unit of length, so zoom and display scale do not matter. Text inside the video can look
 * alike, so every match is returned, top to bottom, for the reader to try.
 * @returns {{ title: Box[], artist: Box | null, sure: boolean }[]} title lines and artist; not
 *   `sure` when the channel row was not seen
 */
export function findUnderVideo(words, size) {
  const low = words.filter((w) => w.y0 > size.height * 0.35 && w.x1 < size.width * 0.75);
  const lines = groupLines(low);
  const found = [];
  for (const first of lines) {
    const margin = first.x0;
    if (margin < size.width * 0.004 || margin > size.width * 0.03) continue;
    const likeTitle = (l, least) =>
      height(l) > margin * 0.6 && height(l) < margin * 1.7 && l.x1 - l.x0 > margin * least;
    const atMargin = (l) => Math.abs(l.x0 - margin) < margin * 0.3;
    const follows = (l, above) => {
      const step = middle(l) - middle(above);
      return atMargin(l) && atMargin(above) && step > margin * 0.8 && step < margin * 1.9;
    };
    if (!likeTitle(first, 1.8) || COMMENTS.test(first.text)) continue;
    if (lines.some((l) => follows(first, l))) continue; // inside a paragraph
    const second = lines.find((l) => follows(l, first) && likeTitle(l, AVATAR));
    const last = second ?? first;
    if (lines.some((l) => follows(l, last) && likeTitle(l, AVATAR))) continue; // a paragraph
    const below = low.filter((w) => {
      const step = middle(w) - middle(last);
      return w.x0 > margin * 3.4 && height(w) < margin * 1.9 && step > margin * 1.4 && step < margin * 2.8;
    });
    const artist = groupLines(below).find((l) => l.x0 < margin * 4.8);
    const cut = size.height - last.y1 < margin * 5; // the window ends right below the title
    found.push({ title: second ? [first, second] : [first], artist: artist ?? null, sure: Boolean(artist || cut) });
  }
  return found;
}
