// Built-in shadcn/ui themes (the tweakcn format theme.js reads), built from the published
// palettes of open-source editor schemes (MIT or Apache-2.0; credits in README.md), plus our
// own Fuchsia. The first one, Gruvbox, is the default.
(() => {
  // A few palette roles make the whole token set: cards and menus step up from the
  // background, secondary surfaces double as hover, charts carry the scheme's accents.
  function tokens(p) {
    return {
      background: p.bg,
      foreground: p.fg,
      card: p.card,
      "card-foreground": p.fg,
      popover: p.pop,
      "popover-foreground": p.fg,
      primary: p.primary,
      "primary-foreground": p.onPrimary,
      secondary: p.secondary,
      "secondary-foreground": p.fg,
      muted: p.muted || p.card,
      "muted-foreground": p.mutedFg,
      accent: p.secondary,
      "accent-foreground": p.fg,
      destructive: p.red,
      "destructive-foreground": p.onPrimary,
      border: p.border,
      input: p.input || p.border,
      ring: p.primary,
      "chart-1": p.charts[0],
      "chart-2": p.charts[1],
      "chart-3": p.charts[2],
      "chart-4": p.charts[3],
      "chart-5": p.charts[4],
      sidebar: p.sidebar || p.card,
      "sidebar-foreground": p.fg,
      "sidebar-accent": p.secondary,
      "sidebar-accent-foreground": p.fg,
      "sidebar-border": p.border,
    };
  }

  const theme = (id, title, shared, dark, light) => ({
    id: `preset:${id}`,
    title,
    source: "built-in",
    vars: { theme: { radius: ".5rem", "font-mono": '"Cascadia Code", "JetBrains Mono", ui-monospace, Consolas, monospace', ...shared }, dark: tokens(dark), light: tokens(light) },
  });

  window.THEME_PRESETS = [
    theme("gruvbox", "Gruvbox", {},
      { bg: "#282828", card: "#32302f", pop: "#3c3836", sidebar: "#1d2021", fg: "#ebdbb2", mutedFg: "#a89984", primary: "#fabd2f", onPrimary: "#282828", secondary: "#3c3836", border: "#504945", red: "#fb4934", charts: ["#fe8019", "#83a598", "#b8bb26", "#fabd2f", "#d3869b"] },
      { bg: "#fbf1c7", card: "#f9f5d7", pop: "#f9f5d7", sidebar: "#f2e5bc", fg: "#3c3836", mutedFg: "#665c54", primary: "#af3a03", onPrimary: "#fbf1c7", secondary: "#ebdbb2", muted: "#f2e5bc", border: "#d5c4a1", red: "#9d0006", charts: ["#af3a03", "#076678", "#79740e", "#b57614", "#8f3f71"] }),
    theme("fuchsia", "Fuchsia", { radius: ".75rem", "font-sans": 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif' },
      { bg: "#0b0a10", card: "#14121b", pop: "#1b1824", sidebar: "#0f0d14", fg: "#eeecf3", mutedFg: "#9c98ab", primary: "#c026d3", onPrimary: "#ffffff", secondary: "#1f1c29", border: "#2a2634", red: "#f87171", charts: ["#d946ef", "#38bdf8", "#34d399", "#fbbf24", "#fb7185"] },
      { bg: "#fbfafc", card: "#ffffff", pop: "#ffffff", sidebar: "#f5f2f7", fg: "#1c1625", mutedFg: "#6b6478", primary: "#a21caf", onPrimary: "#ffffff", secondary: "#f3eef6", muted: "#f6f3f8", border: "#e6dfea", red: "#dc2626", charts: ["#a21caf", "#0284c7", "#059669", "#d97706", "#e11d48"] }),
    theme("material", "Material", { radius: ".375rem", "font-sans": "Roboto, system-ui, sans-serif" },
      { bg: "#263238", card: "#2b3a41", pop: "#314549", sidebar: "#212b30", fg: "#eeffff", mutedFg: "#90a4ae", primary: "#80cbc4", onPrimary: "#263238", secondary: "#3a4d55", border: "#465c66", red: "#f07178", charts: ["#f78c6c", "#82aaff", "#c3e88d", "#ffcb6b", "#c792ea"] },
      { bg: "#fafafa", card: "#ffffff", pop: "#ffffff", sidebar: "#f4f6f7", fg: "#37474f", mutedFg: "#546e7a", primary: "#00796b", onPrimary: "#ffffff", secondary: "#eceff1", muted: "#f2f4f5", border: "#d3e1e8", red: "#e53935", charts: ["#f76d47", "#6182b8", "#91b859", "#f6a434", "#7c4dff"] }),
    theme("nord", "Nord", {},
      { bg: "#2e3440", card: "#3b4252", pop: "#434c5e", sidebar: "#2b303b", fg: "#eceff4", mutedFg: "#b3bccb", primary: "#88c0d0", onPrimary: "#2e3440", secondary: "#434c5e", border: "#4c566a", red: "#bf616a", charts: ["#d08770", "#81a1c1", "#a3be8c", "#ebcb8b", "#b48ead"] },
      { bg: "#eceff4", card: "#f8f9fb", pop: "#ffffff", sidebar: "#e5e9f0", fg: "#2e3440", mutedFg: "#4c566a", primary: "#4c6e98", onPrimary: "#ffffff", secondary: "#e5e9f0", border: "#d8dee9", red: "#bf616a", charts: ["#d08770", "#5e81ac", "#7f9a66", "#c9a650", "#b48ead"] }),
    theme("dracula", "Dracula", {},
      { bg: "#282a36", card: "#2f3241", pop: "#343746", sidebar: "#21222c", fg: "#f8f8f2", mutedFg: "#a4abcc", primary: "#bd93f9", onPrimary: "#282a36", secondary: "#44475a", border: "#44475a", red: "#ff5555", charts: ["#ffb86c", "#8be9fd", "#50fa7b", "#f1fa8c", "#ff79c6"] },
      { bg: "#fffbeb", card: "#fffdf5", pop: "#ffffff", sidebar: "#f5f0dc", fg: "#1f1f1f", mutedFg: "#6c664b", primary: "#644ac9", onPrimary: "#ffffff", secondary: "#efeddc", border: "#dedccf", red: "#cb3a2a", charts: ["#a34d14", "#036a96", "#14710a", "#846e15", "#a3144d"] }),
    theme("tokyo-night", "Tokyo Night", {},
      { bg: "#1a1b26", card: "#1f2335", pop: "#24283b", sidebar: "#16161e", fg: "#c0caf5", mutedFg: "#9aa5ce", primary: "#7aa2f7", onPrimary: "#1a1b26", secondary: "#292e42", border: "#3b4261", red: "#f7768e", charts: ["#ff9e64", "#7dcfff", "#9ece6a", "#e0af68", "#bb9af7"] },
      { bg: "#e1e2e7", card: "#e9e9ed", pop: "#f0f0f3", sidebar: "#d0d5e3", fg: "#3159b0", mutedFg: "#4c5c96", primary: "#2667c9", onPrimary: "#ffffff", secondary: "#d5d6db", border: "#c4c8da", red: "#f52a65", charts: ["#b15c00", "#007197", "#587539", "#8c6c3e", "#9854f1"] }),
    theme("solarized", "Solarized", { radius: ".375rem" },
      { bg: "#002b36", card: "#073642", pop: "#0a3d4a", sidebar: "#00252f", fg: "#a3b0b0", mutedFg: "#93a1a1", primary: "#b58900", onPrimary: "#002b36", secondary: "#0d4452", border: "#18505d", red: "#dc322f", charts: ["#cb4b16", "#2aa198", "#859900", "#b58900", "#d33682"] },
      { bg: "#fdf6e3", card: "#fffbf0", pop: "#ffffff", sidebar: "#eee8d5", fg: "#586e75", mutedFg: "#5f747b", primary: "#1c6ba3", onPrimary: "#ffffff", secondary: "#eee8d5", border: "#e4dcc4", red: "#dc322f", charts: ["#cb4b16", "#2aa198", "#859900", "#b58900", "#d33682"] }),
    theme("one", "One Dark / Light", {},
      { bg: "#282c34", card: "#2c313a", pop: "#333842", sidebar: "#21252b", fg: "#d7dae0", mutedFg: "#979eaa", primary: "#61afef", onPrimary: "#282c34", secondary: "#3e4451", border: "#3e4451", red: "#e06c75", charts: ["#d19a66", "#56b6c2", "#98c379", "#e5c07b", "#c678dd"] },
      { bg: "#fafafa", card: "#ffffff", pop: "#ffffff", sidebar: "#f0f0f1", fg: "#383a42", mutedFg: "#696c77", primary: "#2f63d0", onPrimary: "#ffffff", secondary: "#eaeaeb", border: "#dbdbdc", red: "#e45649", charts: ["#986801", "#0184bc", "#50a14f", "#c18401", "#a626a4"] }),
    theme("rose-pine", "Rosé Pine", { radius: ".75rem" },
      { bg: "#191724", card: "#1f1d2e", pop: "#26233a", sidebar: "#16141f", fg: "#e0def4", mutedFg: "#908caa", primary: "#ebbcba", onPrimary: "#191724", secondary: "#26233a", border: "#403d52", red: "#eb6f92", charts: ["#f6c177", "#9ccfd8", "#31748f", "#ebbcba", "#c4a7e7"] },
      { bg: "#faf4ed", card: "#fffaf3", pop: "#fffaf3", sidebar: "#f2e9e1", fg: "#575279", mutedFg: "#6a6584", primary: "#286983", onPrimary: "#faf4ed", secondary: "#f2e9e1", border: "#dfdad9", red: "#b4637a", charts: ["#ea9d34", "#56949f", "#286983", "#d7827e", "#907aa9"] }),
    theme("everforest", "Everforest", {},
      { bg: "#2d353b", card: "#343f44", pop: "#3d484d", sidebar: "#272e33", fg: "#d3c6aa", mutedFg: "#a9b4ab", primary: "#a7c080", onPrimary: "#2d353b", secondary: "#3d484d", border: "#475258", red: "#e67e80", charts: ["#e69875", "#7fbbb3", "#83c092", "#dbbc7f", "#d699b6"] },
      { bg: "#fdf6e3", card: "#fffbef", pop: "#fffbef", sidebar: "#f4f0d9", fg: "#5c6a72", mutedFg: "#66735f", primary: "#5c6b00", onPrimary: "#fdf6e3", secondary: "#efebd4", border: "#e0dcc7", red: "#f85552", charts: ["#f57d26", "#3a94c5", "#35a77c", "#dfa000", "#df69ba"] }),
    theme("kanagawa", "Kanagawa", {},
      { bg: "#1f1f28", card: "#2a2a37", pop: "#363646", sidebar: "#16161d", fg: "#dcd7ba", mutedFg: "#a6a69c", primary: "#7e9cd8", onPrimary: "#1f1f28", secondary: "#363646", border: "#54546d", red: "#e46876", charts: ["#ffa066", "#7aa89f", "#98bb6c", "#e6c384", "#d27e99"] },
      { bg: "#f2ecbc", card: "#f6f1cc", pop: "#f8f4d6", sidebar: "#e5ddb0", fg: "#545464", mutedFg: "#625f53", primary: "#4d699b", onPrimary: "#f2ecbc", secondary: "#e7dba0", border: "#dcd5ac", red: "#c84053", charts: ["#cc6d00", "#597b75", "#6f894e", "#77713f", "#b35b79"] }),
  ];
})();
