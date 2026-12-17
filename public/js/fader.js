// Volume fader: equal lengths are equal steps in dB. The far left is off, HOME_POSITION is
// 0 dB (unchanged) and the stretch to its right boosts up to +10 dB.
export const FADER_MAX = 1000;
export const HOME_POSITION = 800;
const STEPS_PER_DB = 20;

export function faderToDb(pos) {
  if (pos <= 0) return -Infinity;
  return (Math.min(pos, FADER_MAX) - HOME_POSITION) / STEPS_PER_DB;
}

export const dbToGain = (db) => (db === -Infinity ? 0 : 10 ** (db / 20));

/** The magnet: a fader dragged close to 0 dB lands on it. */
export const snapToHome = (pos, radius = 20) => (Math.abs(pos - HOME_POSITION) <= radius ? HOME_POSITION : pos);

/** Whole dB with a sign, or null when the fader is off. */
export function dbLabel(db) {
  if (db === -Infinity) return null;
  const r = Math.round(db);
  if (r === 0) return '0';
  return r > 0 ? `+${r}` : `−${-r}`;
}
