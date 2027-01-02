/**
 * The player's stylesheet. Values follow the Chaox UI kit (dark surfaces, violet accent, Inter for UI text, a
 * monospace face for data) without importing it. Everything is scoped under `.cxp`; the Player injects it once per
 * document, and the build also writes it to dist/player.css for pages that would rather link it.
 */

export const STYLE_ID = 'cxp-styles';

export const CSS = `
.cxp {
  --cxp-bg: #080b11;
  --cxp-surface: #0d1219;
  --cxp-surface-2: #131a24;
  --cxp-surface-3: #19212d;
  --cxp-line: rgb(148 163 184 / 0.14);
  --cxp-line-strong: rgb(148 163 184 / 0.28);
  --cxp-line-field: #64728a;
  --cxp-fg: #e6ebf2;
  --cxp-fg-2: #a9b4c4;
  --cxp-fg-3: #7c889b;
  --cxp-accent: #7c3aed;
  --cxp-accent-hover: #8b5cf6;
  --cxp-on-accent: #ffffff;
  --cxp-accent-fg: #a78bfa;
  --cxp-success: #10b981;
  --cxp-success-fg: #4ade80;
  --cxp-warning: #f59e0b;
  --cxp-warning-fg: #fbbf24;
  --cxp-danger: #dc2626;
  --cxp-danger-fg: #f87171;
  --cxp-info-fg: #60a5fa;
  --cxp-plot: #0a0e15;
  --cxp-plot-grid: rgb(148 163 184 / 0.09);
  --cxp-plot-axis: rgb(148 163 184 / 0.3);
  --cxp-plot-label: #7c889b;
  --cxp-plot-edge: rgb(148 163 184 / 0.3);
  --cxp-series-1: #22d3ee;
  --cxp-series-2: #e879f9;
  --cxp-series-3: #a3e635;
  --cxp-series-4: #fbbf24;
  --cxp-series-5: #fb7185;
  --cxp-font: 'Inter', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  --cxp-mono: 'JetBrains Mono', ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
  container: cxp / inline-size;
  color-scheme: dark;
  display: block;
  min-width: 0;
  background: var(--cxp-bg);
  color: var(--cxp-fg);
  font-family: var(--cxp-font);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  text-align: left;
}
.cxp[data-theme='light'] {
  --cxp-bg: #f5f6fa;
  --cxp-surface: #ffffff;
  --cxp-surface-2: #f1f3f8;
  --cxp-surface-3: #e7eaf1;
  --cxp-line: rgb(15 23 42 / 0.1);
  --cxp-line-strong: rgb(15 23 42 / 0.2);
  --cxp-line-field: #768293;
  --cxp-fg: #0f172a;
  --cxp-fg-2: #334155;
  --cxp-fg-3: #5b6678;
  --cxp-accent: #7c3aed;
  --cxp-accent-hover: #6d28d9;
  --cxp-accent-fg: #6d28d9;
  --cxp-success-fg: #15803d;
  --cxp-warning-fg: #b45309;
  --cxp-danger-fg: #dc2626;
  --cxp-info-fg: #2563eb;
  --cxp-plot: #fbfcfe;
  --cxp-plot-grid: rgb(15 23 42 / 0.07);
  --cxp-plot-axis: rgb(15 23 42 / 0.24);
  --cxp-plot-label: #5b6678;
  --cxp-plot-edge: rgb(51 65 85 / 0.32);
  --cxp-series-1: #0891b2;
  --cxp-series-2: #c026d3;
  --cxp-series-3: #4d7c0f;
  --cxp-series-4: #d97706;
  --cxp-series-5: #e11d48;
  color-scheme: light;
}
.cxp *, .cxp *::before, .cxp *::after { box-sizing: border-box; }
.cxp [hidden] { display: none !important; }
.cxp :focus-visible { outline: 2px solid var(--cxp-accent-fg); outline-offset: 2px; }
.cxp button, .cxp input, .cxp select { font: inherit; color: inherit; margin: 0; }
.cxp button:not(:disabled) { cursor: pointer; }

.cxp-sr {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden;
  clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}
.cxp-mono { font-family: var(--cxp-mono); font-variant-numeric: tabular-nums; }

/* Toolbar */
.cxp-bar {
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
  padding: 10px 12px; background: var(--cxp-surface); border-bottom: 1px solid var(--cxp-line);
}
.cxp-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; flex-shrink: 0;
  height: 32px; min-width: 32px; padding: 0 10px; border-radius: 8px;
  border: 1px solid var(--cxp-line); background: var(--cxp-surface-2); color: var(--cxp-fg);
  font-size: 13px; font-weight: 500; line-height: 1; white-space: nowrap; user-select: none;
  transition: background-color 0.15s, border-color 0.15s, color 0.15s;
}
.cxp-btn:hover:enabled { border-color: var(--cxp-line-strong); background: var(--cxp-surface-3); }
.cxp-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.cxp-btn svg { width: 16px; height: 16px; fill: currentColor; flex-shrink: 0; }
.cxp-btn-icon { width: 32px; padding: 0; }
.cxp-btn-primary { background: var(--cxp-accent); border-color: transparent; color: var(--cxp-on-accent); }
.cxp-btn-primary:hover:enabled { background: var(--cxp-accent-hover); border-color: transparent; }
.cxp-btn-ghost { background: transparent; border-color: transparent; color: var(--cxp-fg-3); }
.cxp-btn-ghost:hover:enabled { background: var(--cxp-surface-2); border-color: transparent; color: var(--cxp-fg); }
.cxp-btn-sm { height: 26px; min-width: 26px; padding: 0 8px; font-size: 12px; border-radius: 6px; }
.cxp-btn-sm.cxp-btn-icon { width: 26px; padding: 0; }
.cxp-btn-sm svg { width: 14px; height: 14px; }
.cxp-select, .cxp-input {
  height: 32px; border-radius: 8px; border: 1px solid var(--cxp-line-field); background: var(--cxp-surface-2);
  color: var(--cxp-fg); padding: 0 8px; font-family: var(--cxp-mono); font-size: 12px;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.cxp-select:hover, .cxp-input:hover { border-color: var(--cxp-fg-3); }
.cxp-select:focus-visible, .cxp-input:focus-visible {
  outline: none; border-color: var(--cxp-accent-fg);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--cxp-accent-fg) 18%, transparent);
}
.cxp-range { accent-color: var(--cxp-accent); height: 24px; min-width: 0; cursor: pointer; }
.cxp-seek { flex: 1 1 120px; min-width: 120px; }
/* Wrap controls by available width, never by the number of digits in the current frame.
   A longer readout (e.g. a sampled step) scrolls within its slot. */
.cxp-readout {
  display: flex; align-items: center; flex: 1 1 34ch; min-width: 0; height: 26px;
  overflow-x: auto; scrollbar-width: thin; white-space: nowrap;
  font-family: var(--cxp-mono); font-size: 12px; line-height: 1.25; font-variant-numeric: tabular-nums; color: var(--cxp-fg-2);
}
.cxp-pill {
  display: inline-flex; align-items: center; gap: 6px; height: 22px; padding: 0 9px; border-radius: 999px;
  border: 1px solid var(--cxp-line); background: var(--cxp-surface-2); color: var(--cxp-fg-2);
  font-size: 11px; font-weight: 500; white-space: nowrap;
}
.cxp-pill::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor; opacity: 0.8; }
.cxp-pill[data-tone='accent'] { color: var(--cxp-accent-fg); border-color: color-mix(in srgb, var(--cxp-accent-fg) 36%, transparent); background: color-mix(in srgb, var(--cxp-accent-fg) 12%, transparent); }
.cxp-pill[data-tone='success'] { color: var(--cxp-success-fg); border-color: color-mix(in srgb, var(--cxp-success-fg) 30%, transparent); background: color-mix(in srgb, var(--cxp-success) 12%, transparent); }
.cxp-pill[data-tone='warning'] { color: var(--cxp-warning-fg); border-color: color-mix(in srgb, var(--cxp-warning-fg) 30%, transparent); background: color-mix(in srgb, var(--cxp-warning) 12%, transparent); }
.cxp-pill[data-tone='danger'] { color: var(--cxp-danger-fg); border-color: color-mix(in srgb, var(--cxp-danger-fg) 30%, transparent); background: color-mix(in srgb, var(--cxp-danger) 12%, transparent); }
.cxp-pill[data-tone='busy']::before { background: transparent; border: 1.5px solid currentColor; border-top-color: transparent; width: 9px; height: 9px; animation: cxp-spin 0.8s linear infinite; }
.cxp-live[aria-pressed='true'] { color: var(--cxp-danger-fg); }
.cxp-live svg { width: 10px; height: 10px; }
.cxp-spacer { flex: 1 1 0; }
@keyframes cxp-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .cxp-pill[data-tone='busy']::before { animation-duration: 3s; } }

/* A compact, linked scene has a single host-owned clock. */
.cxp-scene-only .cxp-bar { display: none; }
.cxp-scene-only .cxp-body { padding: 0; }
/* The host measures content height to resize its iframe. Avoid any dependency on viewport height here. */
.cxp-scene-only .cxp-plot-spatial { min-height: 130px; }
.cxp-chart-seek { cursor: crosshair; }
.cxp-chart-seek:focus-visible { outline: 2px solid var(--cxp-accent-fg); outline-offset: -2px; }

/* Messages */
.cxp-error, .cxp-notice {
  margin: 12px 12px 0; padding: 12px 14px; border-radius: 12px; font-size: 13px; color: var(--cxp-fg-2);
  border: 1px solid color-mix(in srgb, var(--cxp-danger-fg) 28%, transparent);
  background: color-mix(in srgb, var(--cxp-danger) 9%, transparent);
}
.cxp-notice { border-color: color-mix(in srgb, var(--cxp-warning-fg) 28%, transparent); background: color-mix(in srgb, var(--cxp-warning) 8%, transparent); }
.cxp-error-title { color: var(--cxp-danger-fg); font-weight: 600; overflow-wrap: anywhere; }
.cxp-error-meta { margin-top: 2px; font-family: var(--cxp-mono); font-size: 12px; color: var(--cxp-fg-3); }
.cxp-error-source { margin: 8px 0 0; padding: 6px 10px; border-radius: 8px; background: var(--cxp-surface-2); font-family: var(--cxp-mono); font-size: 12px; color: var(--cxp-fg); white-space: pre-wrap; overflow-wrap: anywhere; font-variant-ligatures: none; }
.cxp-error details { margin-top: 8px; }
.cxp-error summary { cursor: pointer; color: var(--cxp-fg-3); font-size: 12px; }
.cxp-error pre { margin: 6px 0 0; max-height: 240px; overflow: auto; font-family: var(--cxp-mono); font-size: 11.5px; white-space: pre-wrap; color: var(--cxp-fg-2); font-variant-ligatures: none; }

/* Body */
.cxp-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; padding: 12px; }
.cxp-main, .cxp-side { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.cxp-eyebrow { font-size: 11px; font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase; color: var(--cxp-fg-3); }
.cxp-grid { display: grid; gap: 12px; align-items: start; grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr)); }
.cxp-grid-charts { grid-template-columns: repeat(auto-fill, minmax(min(100%, 300px), 1fr)); }
.cxp-grid-cards { grid-template-columns: repeat(auto-fill, minmax(min(100%, 220px), 1fr)); }
@container cxp (min-width: 900px) {
  .cxp-body.cxp-with-side { grid-template-columns: minmax(0, 1fr) 280px; }
  .cxp-side { align-self: start; position: sticky; top: 12px; }
}
/* The player is as high as its container, and the first panels take what is left of that height. */
.cxp-fill { display: flex; flex-direction: column; height: 100%; }
.cxp-fill .cxp-body { flex: 1; min-height: 0; grid-template-rows: minmax(0, 1fr); padding: 0; gap: 0; }
.cxp-fill .cxp-body.cxp-with-side { grid-template-columns: minmax(0, 1fr) clamp(280px, 26cqi, 440px); }
.cxp-fill .cxp-main, .cxp-fill .cxp-side { align-self: stretch; position: static; overflow-y: auto; padding: 12px; }
.cxp-fill .cxp-side { border-left: 1px solid var(--cxp-line); }
.cxp-fill .cxp-params { flex-shrink: 0; }
.cxp-fill .cxp-main > .cxp-grid-space, .cxp-fill .cxp-grid-space[hidden] + .cxp-grid-charts {
  flex: 1 0 auto; align-items: stretch; grid-auto-rows: minmax(260px, 1fr);
}
.cxp-fill .cxp-main .cxp-panel { display: flex; flex-direction: column; }
.cxp-fill .cxp-main .cxp-plot { flex: 1; height: auto; max-height: none; aspect-ratio: auto; }
.cxp-fill .cxp-main .cxp-canvas { position: absolute; inset: 0; }
@container cxp (max-width: 520px) {
  .cxp-bar { gap: 6px; padding: 8px; }
  .cxp-readout { order: 9; flex-basis: 100%; }
  .cxp-seek { order: 10; flex-basis: 100%; }
  .cxp-body { padding: 8px; gap: 8px; }
}
.cxp-empty { padding: 48px 16px; text-align: center; color: var(--cxp-fg-3); font-size: 13px; }

/* Panels */
.cxp-panel { min-width: 0; border: 1px solid var(--cxp-line); border-radius: 12px; background: var(--cxp-surface); overflow: hidden; }
.cxp-panel-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-height: 40px; padding: 6px 8px 6px 12px; border-bottom: 1px solid var(--cxp-line); }
.cxp-panel-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--cxp-mono); font-size: 13px; font-weight: 500; color: var(--cxp-fg); }
.cxp-badge { display: inline-flex; align-items: center; height: 20px; padding: 0 7px; border-radius: 999px; border: 1px solid var(--cxp-line); background: var(--cxp-surface-2); color: var(--cxp-fg-3); font-size: 11px; font-weight: 500; white-space: nowrap; }
.cxp-panel-meta { margin-left: auto; font-family: var(--cxp-mono); font-size: 11px; color: var(--cxp-fg-3); white-space: nowrap; font-variant-numeric: tabular-nums; }
.cxp-panel-meta.cxp-chosen { color: var(--cxp-fg); overflow: hidden; text-overflow: ellipsis; }
.cxp-plot { position: relative; background: var(--cxp-plot); }
.cxp-plot-spatial { width: 100%; aspect-ratio: var(--cxp-ar, 4 / 3); max-height: 560px; }
.cxp-canvas { display: block; width: 100%; height: 100%; touch-action: pan-y pinch-zoom; }
.cxp-canvas[data-touch-pan] { touch-action: none; }
.cxp-touch-pan, .cxp-touch-fit { display: none; }
@media (any-pointer: coarse) {
  .cxp-touch-pan, .cxp-touch-fit { display: inline-flex; }
  /* The sandbox iframe is as tall as its contents. Use panel width, not iframe height,
     to keep the fitted scene visible on phones held sideways. */
  @container cxp (min-width: 521px) and (max-width: 1023px) {
    .cxp-plot-spatial { max-height: min(23cqi, 220px); }
    .cxp-bar { padding-block: 4px; }
    .cxp-body { padding-block: 4px; }
  }
  @container cxp (min-width: 521px) and (max-width: 740px) {
    .cxp-plot-spatial { max-height: 130px; }
    .cxp-bar { padding-inline: 6px; gap: 4px; }
    .cxp-seek { flex-basis: 52px; min-width: 52px; }
    .cxp-readout { font-size: 11px; }
    .cxp-spacer { display: none; }
  }
  @container cxp (max-width: 360px) {
    .cxp-panel-head:has(.cxp-touch-pan) .cxp-panel-meta { order: 1; flex-basis: 100%; margin-left: 0; }
    .cxp-touch-pan { margin-left: auto; }
  }
  .cxp-touch-pan, .cxp-touch-pan + .cxp-btn { width: auto; height: 32px; padding: 0 9px; }
  .cxp-touch-pan + .cxp-btn svg { display: none; }
  .cxp-touch-pan[aria-pressed='true']:enabled { color: var(--cxp-on-accent); background: var(--cxp-accent); }
}
.cxp-legend {
  display: inline-flex; align-items: center; gap: 5px; flex-shrink: 0;
  font-family: var(--cxp-mono); font-size: 10.5px; color: var(--cxp-fg-3); font-variant-numeric: tabular-nums;
}
.cxp-legend-bar { width: 56px; height: 6px; border-radius: 3px; }
.cxp-legend:not([hidden]) + .cxp-panel-meta { margin-left: 8px; }
.cxp-legend:not([hidden]) { margin-left: auto; }
.cxp-plot-chart { height: 168px; }
/* As high as a chart with its legend. */
.cxp-plot-bars { height: 201px; }
.cxp-chart-legend { display: flex; flex-wrap: wrap; gap: 2px 14px; padding: 6px 12px 8px; font-size: 12px; border-top: 1px solid var(--cxp-line); }
.cxp-key { display: inline-flex; align-items: center; gap: 6px; min-width: 0; color: var(--cxp-fg-2); }
.cxp-key-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cxp-swatch { width: 8px; height: 8px; border-radius: 2px; flex-shrink: 0; }
.cxp-swatch-measured { border-radius: 50%; border: 1.5px solid currentColor; }
.cxp-key-value { font-family: var(--cxp-mono); color: var(--cxp-fg); font-variant-numeric: tabular-nums; }
.cxp-chart-now { margin-left: auto; font-family: var(--cxp-mono); font-size: 18px; font-weight: 600; color: var(--cxp-fg); font-variant-numeric: tabular-nums; }

/* Scene keys, overlays and inspection */
.cxp-inspect, .cxp-layers, .cxp-state-keys {
  display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: center;
  font-size: 12px; color: var(--cxp-fg-2); padding: 5px 10px; border-top: 1px solid var(--cxp-line);
}
.cxp-layers:empty, .cxp-state-keys:empty { display: none; }
.cxp-state-keys { gap: 8px 16px; padding-block: 9px; }
.cxp-inspect-value { flex: 1 1 140px; min-width: 0; overflow-wrap: anywhere; }
.cxp-inspecting .cxp-inspect-value { color: var(--cxp-warning-fg); font: 12px/1.6 var(--cxp-mono); }
/* In a fitted panel, wrapping live coordinates onto another line would resize the canvas above them. */
.cxp-fill .cxp-inspecting .cxp-inspect-value { block-size: 2lh; overflow-y: auto; }
.cxp-inspect .cxp-btn { font-size: 18px; min-width: 32px; min-height: 32px; }
.cxp-layer { max-width: 100%; overflow: hidden; }
.cxp-layer[aria-pressed=true] { color: var(--cxp-accent-fg); border-color: var(--cxp-accent-fg); }
.cxp-plot-spatial .cxp-canvas { cursor: crosshair; }
.cxp-canvas:focus-visible { outline: 2px solid var(--cxp-accent-fg); outline-offset: -2px; }
@media (pointer: coarse) {
  .cxp-inspect .cxp-btn, .cxp-layer { min-height: 42px; min-width: 42px; }
}

/* Value cards */
.cxp-card-body { padding: 10px 12px 12px; font-size: 13px; }
.cxp-big { font-size: 24px; font-weight: 600; letter-spacing: -0.01em; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.cxp-kv { display: grid; grid-template-columns: minmax(0, auto) minmax(0, 1fr); gap: 4px 12px; margin: 0; }
.cxp-kv dt { color: var(--cxp-fg-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cxp-kv dd { margin: 0; text-align: right; font-family: var(--cxp-mono); font-size: 12.5px; color: var(--cxp-fg); overflow-wrap: anywhere; }
.cxp-table-wrap { max-height: 260px; overflow: auto; }
.cxp-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.cxp-table th { position: sticky; top: 0; background: var(--cxp-surface); text-align: left; font-weight: 500; color: var(--cxp-fg-3); padding: 4px 8px; border-bottom: 1px solid var(--cxp-line); white-space: nowrap; }
.cxp-table td { padding: 4px 8px; border-bottom: 1px solid var(--cxp-line); font-family: var(--cxp-mono); color: var(--cxp-fg); white-space: nowrap; }
.cxp-pre { margin: 0; max-height: 260px; overflow: auto; font-family: var(--cxp-mono); font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--cxp-fg-2); }

/* Logs */
.cxp-logs { max-height: 260px; overflow: auto; font-family: var(--cxp-mono); font-size: 12px; }
.cxp-log { display: flex; gap: 10px; padding: 4px 12px; border-top: 1px solid var(--cxp-line); }
.cxp-log:first-child { border-top: 0; }
.cxp button.cxp-log-at { border: 0; padding: 0; background: none; font: inherit; color: var(--cxp-accent-fg); cursor: pointer; }
.cxp button.cxp-log-at:hover { text-decoration: underline; }
.cxp-log-at { flex-shrink: 0; color: var(--cxp-fg-3); white-space: nowrap; }
.cxp-log-level { flex-shrink: 0; width: 3.2em; color: var(--cxp-fg-3); }
.cxp-log[data-level='warn'] .cxp-log-level { color: var(--cxp-warning-fg); }
.cxp-log[data-level='error'] .cxp-log-level, .cxp-log[data-level='error'] .cxp-log-msg { color: var(--cxp-danger-fg); }
.cxp-log[data-level='debug'] .cxp-log-msg { color: var(--cxp-fg-3); }
.cxp-log-msg { min-width: 0; color: var(--cxp-fg-2); white-space: pre-wrap; overflow-wrap: anywhere; }
.cxp-logs-note { padding: 4px 12px; color: var(--cxp-fg-3); font-size: 11px; }

/* Parameters */
.cxp-params { padding: 12px; }
.cxp-params-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
.cxp-field + .cxp-field { margin-top: 14px; }
.cxp-field-label { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-bottom: 4px; font-size: 13px; font-weight: 500; color: var(--cxp-fg-2); }
.cxp-field-label label { min-width: 0; overflow-wrap: anywhere; }
.cxp-params-note { font-size: 12px; color: var(--cxp-fg-3); }
.cxp-param-list { margin: 0; }
.cxp-param-row { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 0 8px; font-size: 13px; }
.cxp-param-row + .cxp-param-row { margin-top: 10px; }
.cxp-param-row dt { min-width: 0; font-weight: 500; color: var(--cxp-fg-2); overflow-wrap: anywhere; }
.cxp-param-row dd { margin: 0; }
.cxp-param-row .cxp-hint { flex-basis: 100%; margin-top: 2px; }
.cxp-param-value { font-family: var(--cxp-mono); color: var(--cxp-fg); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.cxp-unit { color: var(--cxp-fg-3); font-weight: 400; font-size: 12px; }
.cxp-field-row { display: flex; align-items: center; gap: 8px; }
.cxp-field-row .cxp-range { flex: 1 1 auto; }
.cxp-field-row .cxp-input { width: 88px; flex-shrink: 0; height: 30px; }
.cxp-field-row .cxp-input:only-child, .cxp-field-row .cxp-select { width: 100%; flex: 1 1 auto; }
.cxp-check { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; color: var(--cxp-fg-2); cursor: pointer; }
.cxp-check input { width: 16px; height: 16px; accent-color: var(--cxp-accent); }
.cxp-changes { margin-top: 14px; font-size: 13px; color: var(--cxp-fg-2); }
.cxp-changes summary { cursor: pointer; font-weight: 500; }
.cxp-changes ol { max-height: 220px; overflow: auto; margin: 6px 0 0; padding: 0; list-style: none; }
.cxp-changes li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 8px; margin-top: 4px; }
.cxp-params > .cxp-hint { margin: 0 0 10px; }
.cxp-hint { margin-top: 4px; font-size: 12px; color: var(--cxp-fg-3); }
`;

/** Adds the stylesheet to the document once. */
export function injectStyles(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head ?? doc.documentElement).appendChild(style);
}
