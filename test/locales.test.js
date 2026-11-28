import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import en from '../public/js/locales/en.js';

const dir = new URL('../public/js/locales/', import.meta.url);
const codes = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith('.js') && f !== 'en.js')
  .map((f) => f.slice(0, -3));
const placeholders = (s) => (s.match(/\{\w+\}/g) ?? []).sort().join(',');

// The language list in i18n.js touches the DOM, so read the codes from its source.
const listed = [...fs.readFileSync(new URL('../public/js/i18n.js', import.meta.url), 'utf8').matchAll(/code: '([a-z]{2})'/g)].map((m) => m[1]);

test('every listed language has a locale file and vice versa', () => {
  assert.deepEqual([...codes, 'en'].sort(), [...listed].sort());
});

for (const code of codes) {
  test(`${code}: same keys and placeholders as English`, async () => {
    const dict = (await import(new URL(`${code}.js`, dir))).default;
    assert.deepEqual(Object.keys(dict), Object.keys(en));
    for (const [key, value] of Object.entries(en)) {
      assert.equal(typeof dict[key], 'string', key);
      assert.ok(dict[key].trim(), `${key} is empty`);
      assert.equal(placeholders(dict[key]), placeholders(value), `${key} placeholders`);
    }
  });
}
