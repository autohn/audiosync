// Word boxes as recognized on real pages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findInBar, findUnderVideo, groupLines } from '../public/js/title-layout.js';

const words = (...rows) => rows.map(([text, x0, y0, x1, y1]) => ({ text, x0, y0, x1, y1 }));

test('Spotify: takes the player bar, not the big title of the open page', () => {
  const size = { width: 1528, height: 784 };
  const found = findInBar(
    groupLines(
      words(
        ['Never', 583, 205, 700, 235],
        ['Adrenaline', 75, 666, 140, 674],
        ['Ich', 79, 710, 95, 720],
        ['tu', 99, 710, 110, 720],
        ['dir', 113, 710, 127, 720],
        ['weh', 131, 710, 154, 720],
        ['Rammstein', 79, 727, 134, 736],
        ['2:47', 484, 737, 506, 746],
        ['5:01', 1023, 737, 1044, 746],
        ['Playing', 1329, 761, 1375, 772],
      ),
    ),
    size,
  );
  assert.equal(found.title.text, 'Ich tu dir weh');
  assert.equal(found.artist.text, 'Rammstein');
});

test('a bar without a pair of times is not a player', () => {
  const lines = groupLines(words(['Cookies', 20, 700, 80, 712], ['Policy', 20, 718, 70, 730]));
  assert.equal(findInBar(lines, { width: 1528, height: 784 }), null);
});

test('YouTube: the title under the video, with the channel below', () => {
  const found = findUnderVideo(
    words(
      ['Sign', 239, 515, 300, 551], // inside the video
      ['Adios', 24, 1172, 92, 1196],
      ['©', 23, 1216, 83, 1276], // avatar
      ['Rammstein', 103, 1225, 223, 1243],
      ['Official', 231, 1225, 304, 1243],
      ['9.49M', 103, 1258, 150, 1271],
    ),
    { width: 2560, height: 1314 },
  );
  assert.deepEqual([found[0].title.map((l) => l.text), found[0].artist.text], [['Adios'], 'Rammstein Official']);
});

test('YouTube: a title on two lines', () => {
  const [found] = findUnderVideo(
    words(
      ['YOASOBI', 20, 624, 107, 643],
      ['2023.6.4', 20, 657, 151, 681],
      ['YOASOBI', 75, 710, 124, 726],
      ['100M', 36, 779, 79, 792],
    ),
    { width: 1375, height: 812 },
  );
  assert.equal(found.title.length, 2);
});

test('YouTube: the comments header is not a title', () => {
  const size = { width: 1536, height: 730 };
  for (const header of ['1,234 Comments', '2 345 комментариев', 'Комментарии: 12']) {
    const row = header.split(' ').map((w, i) => [w, 16 + i * 60, 400, 70 + i * 60, 416]);
    assert.deepEqual(findUnderVideo(words(...row, ['Add', 68, 450, 100, 462]), size), [], header);
  }
});

test('video page: lettering on the channel picture is not a second line, and a short title counts', () => {
  const size = { width: 1536, height: 730 };
  const picture = [['MA', 17, 715, 54, 730], ['Radiohead', 69, 718, 144, 730]];
  const [found] = findUnderVideo(words(['Radiohead', 17, 686, 104, 701], ...picture), size);
  assert.deepEqual(found.title.map((l) => l.text), ['Radiohead']);
  const [short] = findUnderVideo(words(['Nena', 17, 686, 49, 701], ...picture), size);
  assert.deepEqual(short.title.map((l) => l.text), ['Nena']);
  assert.equal(short.sure, true);
});
