import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FilePlayer, formatTime } from '../public/js/file-player.js';

/** Just enough of an <audio> element: plays at once, the test fires the events. */
class FakeAudio extends EventTarget {
  paused = true;
  currentTime = 0;
  duration = 100;
  ended = false;
  error = null;
  played = [];
  set src(v) {
    this.url = v;
    this.paused = true;
    this.currentTime = 0;
    this.ended = false;
  }
  play() {
    this.paused = false;
    this.played.push(this.url);
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  load() {}
  removeAttribute() {
    this.url = null;
  }
  fire(type) {
    this.dispatchEvent(new Event(type));
  }
  end() {
    this.paused = this.ended = true;
    this.fire('ended');
  }
}

const file = (name) => Object.assign(new Blob([name]), { name });
function playing(...names) {
  const p = new FilePlayer({ createAudio: () => new FakeAudio() });
  p.add(names.map(file));
  p.play();
  p.open();
  p.start();
  return p;
}

test('picked files wait for play, named without the extension', () => {
  const p = new FilePlayer({ createAudio: () => new FakeAudio() });
  p.add([file('01. Song.mp3'), file('Mix vol. 2')]);
  assert.deepEqual(p.files.map((f) => f.name), ['01. Song', 'Mix vol. 2']);
  assert.equal(p.index, 0);
  assert.equal(p.playing, false);
});

test('nothing sounds before the stream takes it', () => {
  const p = new FilePlayer({ createAudio: () => new FakeAudio() });
  p.add([file('a.mp3')]);
  p.play();
  const el = p.open();
  assert.equal(el.paused, true);
  p.start();
  assert.equal(el.paused, false);
});

test('files follow each other and stop after the last one', () => {
  const p = playing('a.mp3', 'b.mp3');
  p.element.end();
  assert.equal(p.index, 1);
  assert.equal(p.element.paused, false);
  p.element.end();
  assert.equal(p.index, 1);
  assert.equal(p.playing, false);
});

test('a file that can’t be played is marked and skipped', () => {
  const p = playing('a.mp3', 'bad.mp3', 'c.mp3');
  p.next();
  p.element.fire('error');
  assert.equal(p.files[1].failed, true);
  assert.equal(p.index, 2);
  assert.equal(p.element.paused, false);
});

test('removing a file keeps the current one playing, removing the current moves on', () => {
  const p = playing('a.mp3', 'b.mp3', 'c.mp3');
  p.next();
  const url = p.element.url;
  p.remove(0);
  assert.equal(p.current.name, 'b');
  assert.equal(p.element.url, url);
  p.remove(0);
  assert.equal(p.current.name, 'c');
  assert.equal(p.playing, true);
  assert.equal(p.element.paused, false);
  p.remove(0);
  assert.equal(p.current, null);
  assert.equal(p.playing, false);
});

test('the place is kept while another source plays', () => {
  const p = playing('a.mp3');
  p.seek(42);
  p.pause();
  p.close();
  assert.equal(p.open().currentTime, 42);
});

test('a pause by the system shows as a pause', () => {
  const p = playing('a.mp3');
  p.element.pause();
  p.element.fire('pause');
  assert.equal(p.playing, false);
});

test('times', () => {
  assert.equal(formatTime(75.9), '1:15');
  assert.equal(formatTime(3675), '1:01:15');
  assert.equal(formatTime(0), '0:00');
});
