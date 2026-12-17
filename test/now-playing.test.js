import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TitleWatcher, trackInfo } from '../public/js/now-playing.js';

test('track info needs a title and tolerates wrong types', () => {
  assert.equal(trackInfo(null), null);
  assert.equal(trackInfo({ title: '  ', artist: 'Band' }), null);
  assert.equal(trackInfo({ title: 5 }), null);
  assert.deepEqual(trackInfo({ title: 'Song', artist: {} }), { title: 'Song', artist: '' });
  assert.equal(trackInfo({ title: 'x'.repeat(5000) }).title.length, 200);
});

function setup() {
  const page = { title: null, source: 'tab-1', reads: 0 };
  const frames = { latest: () => ({ text: page.title }), get source() { return page.source; }, close() {} };
  const reader = {
    async read(frame) {
      page.reads++;
      return frame.text && { title: frame.text, artist: 'Band', box: {} };
    },
    close() {},
  };
  const watcher = new TitleWatcher({ frames, reader, look: (frame) => frame.text, same: (a, b) => a === b });
  return { page, watcher };
}

test('a title counts after two equal readings, then is not read again until it changes', async () => {
  const { page, watcher } = setup();
  page.title = 'One';
  await watcher.tick(1);
  assert.equal(watcher.track, null);
  await watcher.tick(2);
  assert.deepEqual(watcher.track, { title: 'One', artist: 'Band' });
  await watcher.tick(3);
  assert.equal(page.reads, 2);
  page.title = 'Two';
  await watcher.tick(4);
  assert.equal(watcher.track.title, 'One');
  await watcher.tick(5);
  assert.equal(watcher.track.title, 'Two');
});

test('a hidden title stays until the audio pauses', async () => {
  const { page, watcher } = setup();
  page.title = 'One';
  await watcher.tick(1);
  await watcher.tick(2);
  watcher.gap(3); // a pause with the title in sight changes nothing
  await watcher.tick(4);
  page.title = null;
  await watcher.tick(5);
  assert.equal(watcher.track.title, 'One');
  watcher.gap(6);
  await watcher.tick(7);
  assert.equal(watcher.track, null);
});

test('sharing another tab clears the title', async () => {
  const { page, watcher } = setup();
  page.title = 'One';
  await watcher.tick(1);
  await watcher.tick(2);
  page.source = 'tab-2';
  page.title = null;
  await watcher.tick(3);
  assert.equal(watcher.track, null);
});

test('says the title is not seen only after several readings without one', async () => {
  const { page, watcher } = setup();
  const seen = [];
  watcher.addEventListener('change', () => seen.push(watcher.notSeen));
  await watcher.tick(1);
  await watcher.tick(2);
  assert.equal(watcher.notSeen, false);
  await watcher.tick(3);
  assert.equal(watcher.notSeen, true);
  watcher.gap(4); // the next track may show its name: looking again
  assert.equal(watcher.notSeen, false);
  for (const now of [5, 6, 7]) await watcher.tick(now);
  assert.equal(watcher.notSeen, true);
  page.title = 'One';
  await watcher.tick(8);
  assert.equal(watcher.notSeen, false);
  assert.deepEqual(seen, [true, false, true, false]);
});
