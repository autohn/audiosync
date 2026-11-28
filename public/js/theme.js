// Applies the chosen shadcn/ui theme (tweakcn.com format) to the page.
// A classic script loaded in <head> after theme-presets.js, so colours are in place before
// the first paint. Exposes window.AppTheme for the theme settings (theme list, import).
(() => {
  const KEY = 'audiosync:theme';
  const SHARED = /^(radius|font-(sans|serif|mono)|letter-spacing|tracking-[a-z]+|spacing)$/;
  const LOCAL_FONTS =
    /^(ui-[a-z-]+|system-ui|-apple-system|blinkmacsystemfont|sans-serif|serif|monospace|segoe ui.*|arial|helvetica.*|georgia|times.*|courier.*|consolas|menlo|monaco|cascadia.*|cambria|verdana|tahoma|roboto)$/i;
  const media = matchMedia('(prefers-color-scheme: dark)');
  let state = { mode: 'system', theme: null };
  let applied = [];

  // Values go through style.setProperty, never into a stylesheet; this keeps them plain values.
  function cleanValue(value) {
    const text = String(value ?? '').trim();
    if (!text || text.length > 400 || /[;{}<>\\]|url\s*\(|expression|@import|javascript:/i.test(text)) return '';
    // shadcn before v4 wrote bare HSL channels: "222.2 84% 4.9%"
    if (/^-?[\d.]+(deg)?\s+[\d.]+%\s+[\d.]+%$/.test(text)) return `hsl(${text})`;
    return text;
  }

  function cleanSet(set) {
    const out = {};
    if (!set || typeof set !== 'object') return out;
    for (const [rawName, rawValue] of Object.entries(set)) {
      const name = String(rawName).replace(/^--/, '');
      if (!/^[a-z][a-z0-9-]{0,40}$/.test(name) || name.startsWith('color-')) continue;
      const value = cleanValue(rawValue);
      if (value) out[name] = value;
    }
    return out;
  }

  function cleanTheme(theme) {
    if (!theme || typeof theme !== 'object') return null;
    const vars = { theme: cleanSet(theme.vars?.theme), light: cleanSet(theme.vars?.light), dark: cleanSet(theme.vars?.dark) };
    if (!vars.light.background && !vars.dark.background) return null;
    return {
      id: String(theme.id || 'custom').slice(0, 80),
      title: String(theme.title || theme.id || 'Custom').slice(0, 80),
      source: String(theme.source || '').slice(0, 300),
      vars,
    };
  }

  const hasDark = (theme) => Boolean(theme?.vars.dark.background);
  const hasLight = (theme) => Boolean(theme?.vars.light.background);

  // Built-in schemes (theme-presets.js); the first one is used while no theme is chosen.
  const PRESETS = (window.THEME_PRESETS || []).map(cleanTheme).filter(Boolean);
  const DEFAULT_THEME = PRESETS[0] || null;

  function resolveMode(mode = state.mode, theme = state.theme || DEFAULT_THEME) {
    let wanted = mode === 'light' || mode === 'dark' ? mode : media.matches ? 'dark' : 'light';
    if (theme && wanted === 'dark' && !hasDark(theme)) wanted = 'light';
    if (theme && wanted === 'light' && !hasLight(theme)) wanted = 'dark';
    return wanted;
  }

  // Tokens for one appearance: theme-wide values, the shared ones (radius, fonts) from the
  // other set when this one lacks them, then the appearance's own colours.
  function tokensFor(theme, mode) {
    if (!theme) return {};
    const other = mode === 'dark' ? theme.vars.light : theme.vars.dark;
    const shared = Object.fromEntries(Object.entries(other).filter(([name]) => SHARED.test(name)));
    return { ...theme.vars.theme, ...shared, ...theme.vars[mode] };
  }

  function loadFonts(tokens) {
    const families = new Set();
    for (const name of ['font-sans', 'font-mono', 'font-serif']) {
      const first = (tokens[name] || '').split(',')[0].trim().replace(/^["']|["']$/g, '');
      if (/^[A-Za-z0-9 ]{2,40}$/.test(first) && !LOCAL_FONTS.test(first)) families.add(first);
    }
    for (const family of families) {
      const id = `theme-font-${family.replace(/\s+/g, '-').toLowerCase()}`;
      if (document.getElementById(id)) continue;
      const link = document.createElement('link');
      link.id = id;
      link.rel = 'stylesheet';
      link.href = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family).replace(/%20/g, '+')}:wght@400;500;600;700&display=swap`;
      document.head.append(link);
    }
  }

  function apply(next = state) {
    state = { mode: ['light', 'dark', 'system'].includes(next.mode) ? next.mode : 'system', theme: cleanTheme(next.theme) };
    const root = document.documentElement;
    const mode = resolveMode();
    const tokens = tokensFor(state.theme || DEFAULT_THEME, mode);
    applied.forEach((name) => root.style.removeProperty(`--${name}`));
    applied = Object.keys(tokens);
    for (const [name, value] of Object.entries(tokens)) root.style.setProperty(`--${name}`, value);
    root.dataset.mode = mode;
    root.style.colorScheme = mode;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta && tokens.background) meta.content = tokens.background;
    if (document.head) loadFonts(tokens);
    document.dispatchEvent(new CustomEvent('app-theme-change', { detail: { ...state, resolved: mode } }));
  }

  function save(next) {
    apply({ mode: next.mode ?? state.mode, theme: next.theme === undefined ? state.theme : next.theme });
    try {
      localStorage.setItem(KEY, JSON.stringify(state));
    } catch {
      // storage unavailable: the choice lasts for this page
    }
  }

  class ThemeError extends Error {
    constructor(code) {
      super(code);
      this.code = code;
    }
  }

  // Theme text from tweakcn's Code tab (":root { … } .dark { … }"), any shadcn theme CSS,
  // a shadcn registry item (JSON with cssVars) or { light, dark, theme }.
  function parseThemeText(text, meta = {}) {
    const source = String(text || '').trim();
    if (!source) throw new ThemeError('empty');
    let vars;
    if (source.startsWith('{')) {
      let json;
      try {
        json = JSON.parse(source);
      } catch {
        throw new ThemeError('json');
      }
      const sets = json.cssVars || json.vars || json;
      vars = { theme: sets.theme || {}, light: sets.light || {}, dark: sets.dark || {} };
      meta = { id: json.name, title: json.title || json.name, ...meta };
    } else {
      vars = { theme: {}, light: {}, dark: {} };
      const blocks = source.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]*)\{([^{}]*)\}/g);
      for (const [, selector, body] of blocks) {
        if (/@theme/.test(selector)) continue;
        const target = /\.dark|\[data-theme=["']?dark/.test(selector) ? vars.dark : /:root|html|\.light|^\s*$/.test(selector) ? vars.light : null;
        if (!target) continue;
        for (const [, name, value] of body.matchAll(/--([\w-]+)\s*:\s*([^;]+);?/g)) target[name] = value.trim();
      }
    }
    const theme = cleanTheme({ id: meta.id || 'custom', title: meta.title || 'Custom', source: meta.source || '', vars });
    if (!theme) throw new ThemeError('no-background');
    return theme;
  }

  function fromRegistryItem(item, source) {
    return cleanTheme({
      id: item.name,
      title: item.title || item.name,
      source,
      vars: { theme: item.cssVars?.theme, light: item.cssVars?.light, dark: item.cssVars?.dark },
    });
  }

  try {
    apply(JSON.parse(localStorage.getItem(KEY) || 'null') || state);
  } catch {
    apply(state);
  }

  media.addEventListener('change', () => {
    if (state.mode === 'system') apply(state);
  });
  // Another tab changed the theme.
  addEventListener('storage', (e) => {
    if (e.key !== KEY) return;
    try {
      apply(JSON.parse(e.newValue || 'null') || { mode: 'system', theme: null });
    } catch {
      // ignore malformed values
    }
  });

  window.AppTheme = {
    KEY,
    get state() {
      return state;
    },
    PRESETS,
    DEFAULT_THEME,
    resolveMode,
    tokensFor,
    save,
    parseThemeText,
    fromRegistryItem,
    cleanValue,
  };
})();
