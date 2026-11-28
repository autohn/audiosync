// Settings dialog: language, light/dark/system appearance and shadcn/ui themes —
// one list of built-in schemes followed by the tweakcn.com gallery, a community theme by
// link, or pasted CSS.
import { t, LANGUAGES, currentLanguage, setLanguage, onLanguageChange } from './i18n.js';

const REGISTRY_URL = 'https://tweakcn.com/r/registry.json';
const THEME_URL = (id) => `https://tweakcn.com/r/themes/${encodeURIComponent(id)}`;
const GALLERY_KEY = 'audiosync:theme-gallery';
const GALLERY_TTL = 24 * 60 * 60 * 1000;

const AppTheme = window.AppTheme;
const $ = (id) => document.getElementById(id);
let gallery = [];
let galleryRequested = false;
let lastStatus = null;

const activeTheme = () => AppTheme.state.theme || AppTheme.DEFAULT_THEME;

function say(key, vars, type = '') {
  lastStatus = key ? { key, vars, type } : null;
  const el = $('theme-status');
  el.textContent = key ? t(key, vars) : '';
  el.className = `theme-status ${type}`;
}

function errorText(e) {
  return { empty: 'themeErrEmpty', json: 'themeErrJson', 'no-background': 'themeErrNoBackground' }[e?.code];
}

function describeCurrent() {
  const { theme, mode } = AppTheme.state;
  const modeKey = { system: 'modeSystem', light: 'modeLight', dark: 'modeDark' }[mode];
  const title = activeTheme()?.title ?? '—';
  $('theme-current').textContent = t('themeCurrent', {
    theme: theme ? title : `${title} (${t('themeDefault')})`,
    mode: t(modeKey),
  });
  $('theme-reset').hidden = !theme;
  for (const input of document.querySelectorAll('input[name="theme-mode"]')) input.checked = input.value === mode;
  updateModeButton();
}

function tile(theme) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'theme-tile';
  button.dataset.id = theme.id;
  const swatch = document.createElement('span');
  swatch.className = 'theme-swatch';
  const tokens = AppTheme.tokensFor(theme, AppTheme.resolveMode(AppTheme.state.mode, theme));
  const set = (target, property, value) => {
    const clean = AppTheme.cleanValue(value);
    if (clean) target.style.setProperty(property, clean);
  };
  set(swatch, '--sw-bg', tokens.background);
  set(swatch, '--sw-fg', tokens.foreground);
  set(swatch, '--sw-border', tokens.border);
  const lines = document.createElement('span');
  lines.append(document.createElement('i'), document.createElement('i'));
  const dots = document.createElement('b');
  for (const name of ['primary', 'chart-2', 'chart-3']) {
    const dot = document.createElement('span');
    set(dot, 'background', tokens[name]);
    dots.append(dot);
  }
  swatch.append(lines, dots);
  const label = document.createElement('strong');
  label.textContent = theme.title;
  button.append(swatch, label);
  button.addEventListener('click', () => {
    AppTheme.save({ theme });
    say('themeApplied', { theme: theme.title }, 'success');
  });
  return button;
}

function render() {
  const query = $('theme-search').value.trim().toLowerCase();
  const matches = (theme) => !query || `${theme.title} ${theme.id}`.toLowerCase().includes(query);
  // built-in schemes first, then the tweakcn.com gallery, all in one list
  const themes = [...AppTheme.PRESETS, ...gallery];
  const active = AppTheme.state.theme;
  // a theme loaded by link or pasted gets a tile of its own in the same list
  if (active && !themes.some((p) => p.id === active.id)) themes.unshift(active);
  $('theme-grid').replaceChildren(...themes.filter(matches).map(tile));
  markActive();
}

function markActive() {
  const id = activeTheme()?.id ?? '';
  for (const b of document.querySelectorAll('.theme-tile')) b.setAttribute('aria-pressed', String(b.dataset.id === id));
  describeCurrent();
}

async function loadGallery() {
  if (galleryRequested) return;
  galleryRequested = true;
  let stored = null;
  try {
    stored = JSON.parse(localStorage.getItem(GALLERY_KEY) || 'null');
  } catch {
    // ignore
  }
  if (stored?.items?.length) {
    gallery = stored.items;
    render();
    if (Date.now() - stored.fetchedAt < GALLERY_TTL) return;
  } else {
    render();
    say('themeGalleryLoading');
  }
  try {
    const response = await fetch(REGISTRY_URL, { cache: 'no-cache' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const registry = await response.json();
    const items = (registry.items || []).map((item) => AppTheme.fromRegistryItem(item, `tweakcn:${item.name}`)).filter(Boolean);
    if (!items.length) throw new Error('empty');
    gallery = items;
    try {
      localStorage.setItem(GALLERY_KEY, JSON.stringify({ fetchedAt: Date.now(), items }));
    } catch {
      // too big or storage unavailable: keep it in memory
    }
    render();
    if (lastStatus?.key === 'themeGalleryLoading') say(null);
  } catch (error) {
    if (!gallery.length) say('themeGalleryError', { error: error.message }, 'error');
  }
}

// tweakcn links: /themes/<id>, /editor/theme?theme=<id>, /r/themes/<id>[.json], or a bare id.
function themeIdFrom(input) {
  const text = input.trim();
  if (!text) return '';
  if (!/^https?:\/\//i.test(text)) return /^[\w-]{2,80}$/.test(text) ? text : '';
  let url;
  try {
    url = new URL(text);
  } catch {
    return '';
  }
  if (!/(^|\.)tweakcn\.com$/.test(url.hostname)) return '';
  const fromQuery = url.searchParams.get('theme');
  if (fromQuery && /^[\w-]{2,80}$/.test(fromQuery)) return fromQuery;
  const match = url.pathname.match(/\/themes\/([\w-]{2,80})(?:\.json)?\/?$/);
  return match ? match[1] : '';
}

async function loadByLink(event) {
  event.preventDefault();
  const input = $('theme-link');
  const id = themeIdFrom(input.value);
  if (!id) return say('themeLinkInvalid', null, 'error');
  const known = gallery.find((theme) => theme.id === id);
  if (known) {
    AppTheme.save({ theme: known });
    input.value = '';
    return say('themeApplied', { theme: known.title }, 'success');
  }
  say('themeLoading');
  for (const url of [THEME_URL(id), `${THEME_URL(id)}.json`]) {
    try {
      const response = await fetch(url);
      if (!response.ok) continue;
      const theme = AppTheme.parseThemeText(await response.text(), { id, source: url });
      AppTheme.save({ theme });
      input.value = '';
      render();
      return say('themeApplied', { theme: theme.title }, 'success');
    } catch (error) {
      if (errorText(error)) say(errorText(error), null, 'error');
    }
  }
  say('themeNotFound', null, 'error');
}

function applyPasted(event) {
  event.preventDefault();
  try {
    const theme = AppTheme.parseThemeText($('theme-paste').value, { title: t('themeCustom'), source: 'pasted' });
    AppTheme.save({ theme });
    render();
    say('themeApplied', { theme: theme.title }, 'success');
  } catch (error) {
    say(errorText(error) ?? 'themeErrEmpty', null, 'error');
  }
}

function updateModeButton() {
  const btn = $('btn-mode');
  if (!btn) return;
  const dark = document.documentElement.dataset.mode === 'dark';
  btn.dataset.next = dark ? 'light' : 'dark';
  btn.title = t(dark ? 'modeLight' : 'modeDark');
  btn.setAttribute('aria-label', btn.title);
}

export function initSettings() {
  const langSelects = [$('lang-select'), $('settings-lang')];
  for (const select of langSelects) {
    select.replaceChildren(...LANGUAGES.map((l) => new Option(l.name, l.code)));
    select.value = currentLanguage();
    select.addEventListener('change', () => setLanguage(select.value));
  }
  onLanguageChange((code) => {
    for (const select of langSelects) select.value = code;
    describeCurrent();
    if (lastStatus) say(lastStatus.key, lastStatus.vars, lastStatus.type);
  });

  const dialog = $('settings');
  $('btn-settings').addEventListener('click', () => {
    render();
    dialog.showModal();
    loadGallery();
  });
  $('settings-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close(); // click on the backdrop
  });

  $('btn-mode').addEventListener('click', (e) => AppTheme.save({ mode: e.currentTarget.dataset.next }));
  for (const input of document.querySelectorAll('input[name="theme-mode"]')) {
    input.addEventListener('change', () => {
      if (input.checked) AppTheme.save({ mode: input.value });
    });
  }
  $('theme-reset').addEventListener('click', () => {
    AppTheme.save({ theme: null });
    say(null);
  });
  $('theme-search').addEventListener('input', render);
  $('theme-link-form').addEventListener('submit', loadByLink);
  $('theme-paste-form').addEventListener('submit', applyPasted);
  document.addEventListener('app-theme-change', () => {
    // swatches follow the light/dark choice
    if (dialog.open) render();
    else describeCurrent();
  });
  describeCurrent();
}
