import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FADER_MAX, HOME_POSITION, dbLabel, dbToGain, faderToDb, snapToHome } from '../public/js/fader.js';

test('the far left is off, home is 0 dB, the track spans −40…+10 dB', () => {
  assert.equal(faderToDb(0), -Infinity);
  assert.equal(faderToDb(1), -39.95);
  assert.equal(faderToDb(HOME_POSITION), 0);
  assert.equal(faderToDb(FADER_MAX), 10);
  assert.equal(dbToGain(-Infinity), 0);
  assert.equal(dbToGain(0), 1);
});

test('a dragged fader snaps onto 0 dB only close to it', () => {
  assert.equal(snapToHome(HOME_POSITION + 15), HOME_POSITION);
  assert.equal(snapToHome(HOME_POSITION - 20), HOME_POSITION);
  assert.equal(snapToHome(HOME_POSITION + 21), HOME_POSITION + 21);
});

test('labels are whole dB with a sign', () => {
  assert.equal(dbLabel(0), '0');
  assert.equal(dbLabel(-0.3), '0');
  assert.equal(dbLabel(2.6), '+3');
  assert.equal(dbLabel(-12.2), '−12');
  assert.equal(dbLabel(-Infinity), null);
});
