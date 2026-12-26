/** Number formatting for readouts, ticks and cards. */

/** Up to `digits` significant digits; exponent form for very large or small magnitudes. */
export function formatNumber(value: number | null | undefined, digits = 4): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '–';
  if (!Number.isFinite(value)) return value > 0 ? '∞' : '−∞';
  if (value === 0) return '0';
  const abs = Math.abs(value);
  if (Number.isInteger(value) && abs < 1e15) return value.toString();
  if (abs >= 1e6 || abs < 1e-3) return value.toExponential(Math.max(0, digits - 2)).replace('e+', 'e');
  return String(Number(value.toPrecision(digits)));
}

/** A tick label: as short as the tick step allows, and with all the digits that tell it from the next one. */
export function formatTick(value: number, step: number): string {
  const abs = Math.abs(value);
  if (abs < step * 1e-9) return '0';
  const place = Math.floor(Math.log10(step) + 1e-9);
  const digits = (count: number): number => Math.max(0, Math.min(12, count));
  if (abs >= 1e6 || abs < 1e-3) {
    return value.toExponential(digits(Math.floor(Math.log10(abs) + 1e-9) - place)).replace('e+', 'e');
  }
  return value.toFixed(digits(-place));
}

/** Simulation time as a readout. */
export function formatTime(t: number | null | undefined): string {
  return t === null || t === undefined ? '–' : formatNumber(t, 5);
}
