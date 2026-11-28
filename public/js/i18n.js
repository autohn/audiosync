// Interface language. English is built in; other locales load on demand from ./locales/.
// Switching happens live: static text is re-applied and views re-render through
// onLanguageChange(), so a running broadcast is never interrupted.
import en from './locales/en.js';

export const LANGUAGES = [
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Español' },
  { code: 'pt', name: 'Português (Brasil)' },
  { code: 'fr', name: 'Français' },
  { code: 'de', name: 'Deutsch' },
  { code: 'it', name: 'Italiano' },
  { code: 'pl', name: 'Polski' },
  { code: 'uk', name: 'Українська' },
  { code: 'ru', name: 'Русский' },
  { code: 'tr', name: 'Türkçe' },
  { code: 'ar', name: 'العربية', dir: 'rtl' },
  { code: 'hi', name: 'हिन्दी' },
  { code: 'zh', name: '简体中文' },
  { code: 'ja', name: '日本語' },
  { code: 'ko', name: '한국어' },
];

const KEY = 'audiosync:lang';
const listeners = new Set();
let dict = en;
let current = 'en';

export function t(key, vars) {
  let s = dict[key] ?? en[key] ?? key;
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m));
  return s;
}

export const currentLanguage = () => current;

export function onLanguageChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export async function setLanguage(code, { persist = true } = {}) {
  const lang = LANGUAGES.find((l) => l.code === code) ?? LANGUAGES[0];
  let next = en;
  if (lang.code !== 'en') {
    try {
      next = (await import(`./locales/${lang.code}.js`)).default;
    } catch (e) {
      console.warn(`Locale ${lang.code} failed to load, staying in English`, e);
      return setLanguage('en', { persist: false });
    }
  }
  dict = next;
  current = lang.code;
  document.documentElement.lang = lang.code;
  document.documentElement.dir = lang.dir ?? 'ltr';
  if (persist) {
    try {
      localStorage.setItem(KEY, lang.code);
    } catch {
      // storage unavailable
    }
  }
  applyI18n();
  for (const fn of listeners) fn(current);
}

/** English unless the user picked another language (or ?lang=xx is in the URL). */
export function initLanguage() {
  let saved = null;
  try {
    saved = new URLSearchParams(location.search).get('lang') || localStorage.getItem(KEY);
  } catch {
    // storage unavailable
  }
  return setLanguage(saved || 'en', { persist: false });
}

export function applyI18n(root = document) {
  for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) el.placeholder = t(el.dataset.i18nPlaceholder);
  for (const el of root.querySelectorAll('[data-i18n-title]')) {
    el.title = t(el.dataset.i18nTitle);
    el.setAttribute('aria-label', el.title);
  }
}
