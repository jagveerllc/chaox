/** Canvas colors and fonts, read from the player's CSS custom properties (canvases can't use var() directly). */

export interface CanvasTheme {
  /** Plot background. */
  plot: string;
  /** Grid lines. */
  grid: string;
  /** World bounds outline and axes. */
  axis: string;
  /** Tick labels and quiet text. */
  label: string;
  /** Edges in networks. */
  edge: string;
  /** Emphasis (the chart cursor). */
  highlight: string;
  /** Series colors, in order. */
  series: string[];
  sans: string;
  mono: string;
  /** The page and panel surfaces, text and panel borders (what an export draws around the plots). */
  bg: string;
  surface: string;
  fg: string;
  fg2: string;
  line: string;
}

const DARK: CanvasTheme = {
  plot: '#0a0e15',
  grid: 'rgba(148,163,184,0.10)',
  axis: 'rgba(148,163,184,0.28)',
  label: '#7c889b',
  edge: 'rgba(148,163,184,0.35)',
  highlight: '#a78bfa',
  series: ['#22d3ee', '#e879f9', '#a3e635', '#fbbf24', '#fb7185'],
  sans: "Inter, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
  mono: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
  bg: '#080b11',
  surface: '#0d1219',
  fg: '#e6ebf2',
  fg2: '#a9b4c4',
  line: 'rgba(148,163,184,0.14)',
};

/** The light theme's values, for a player that isn't in a document (its styles don't apply there). */
const LIGHT: CanvasTheme = {
  ...DARK,
  plot: '#fbfcfe',
  grid: 'rgba(15,23,42,0.07)',
  axis: 'rgba(15,23,42,0.24)',
  label: '#5b6678',
  edge: 'rgba(51,65,85,0.32)',
  highlight: '#6d28d9',
  series: ['#0891b2', '#c026d3', '#4d7c0f', '#d97706', '#e11d48'],
  bg: '#f5f6fa',
  surface: '#ffffff',
  fg: '#0f172a',
  fg2: '#334155',
  line: 'rgba(15,23,42,0.1)',
};

export function readTheme(root: HTMLElement): CanvasTheme {
  const FALLBACK = root.dataset['theme'] === 'light' ? LIGHT : DARK;
  let style: CSSStyleDeclaration | null = null;
  try {
    style = getComputedStyle(root);
  } catch {
    style = null;
  }
  const read = (name: string, fallback: string): string => style?.getPropertyValue(name).trim() || fallback;
  return {
    plot: read('--cxp-plot', FALLBACK.plot),
    grid: read('--cxp-plot-grid', FALLBACK.grid),
    axis: read('--cxp-plot-axis', FALLBACK.axis),
    label: read('--cxp-plot-label', FALLBACK.label),
    edge: read('--cxp-plot-edge', FALLBACK.edge),
    highlight: read('--cxp-accent-fg', FALLBACK.highlight),
    series: FALLBACK.series.map((c, i) => read(`--cxp-series-${i + 1}`, c)),
    sans: read('--cxp-font', FALLBACK.sans),
    mono: read('--cxp-mono', FALLBACK.mono),
    bg: read('--cxp-bg', FALLBACK.bg),
    surface: read('--cxp-surface', FALLBACK.surface),
    fg: read('--cxp-fg', FALLBACK.fg),
    fg2: read('--cxp-fg-2', FALLBACK.fg2),
    line: read('--cxp-line', FALLBACK.line),
  };
}
