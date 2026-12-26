/**
 * The C1 palettes (evenly spaced stops, interpolated to 256 entries) and the
 * mapping of numbers to colors.
 */

export const PALETTES = [
  'viridis',
  'magma',
  'inferno',
  'plasma',
  'cividis',
  'turbo',
  'gray',
  'coolwarm',
  'bearing',
] as const;
export type PaletteName = (typeof PALETTES)[number];

// Except for bearing, generated from matplotlib 3.11: colormaps[name](i / 32) for i in 0..32, as rrggbb.
const STOPS: Record<PaletteName, string> = {
  // A cyclic, high-contrast scale for radians. The two ends describe the same direction.
  bearing: '78e7a663dbef779bffb794ffeb89f6ff8494ffcc7299f68678e7a6',
  viridis:
    '440154470d6048186a482374472d7b4537814240863e49893b528b375b8d33638d2f6b8e2c728e297a8e26828e23898e21918c1f988b1fa08822a78528ae8032b67a3fbc734ec36b5ec96270cf5784d44b98d83eaddc30c2df23d8e219ece51bfde725',
  magma:
    '0000040303120a0822130d341d114729115a36106b440f7651127c5d177f6a1c81762181832681902a819c2e7faa337db73779c43c75d0416fdc4869e75263ef5d5ef56b5cf9795dfc8961fd9869fea772feb67cfec488fed395fde2a3fcf0b2fcfdbf',
  inferno:
    '0000040403120b0724150b37210c4a2f0a5b3d09654a0c6b57106e64156e71196e7d1e6d8a226a972766a32c61b0315bbc3754c73e4cd24644db503be45a31eb6628f1731df68013f98e09fb9d07fcac11fbbc21f9cb35f5db4cf2ea69f3f68afcffa4',
  plasma:
    '0d08872206903105973f049c4c02a15901a56600a77201a87e03a88a09a59511a1a01a9caa2395b32c8ebc3587c43e7fcc4778d35171da5a6ae06363e66c5ceb7655f0804ef58b47f89540fba139fdac33feb82cfdc527fcd225f8df25f4ed27f0f921',
  cividis:
    '00224e00285b002e6a0533711a386f273e6e32436d3b496c434e6c4b546c535a6d5a5f6e61656f686a716f70737676767d7c788482798c8878938e789b9476a39a74aba072b4a76fbcae6cc4b468cdbb63d5c25edec958e7d150f0d846f9e03afee838',
  turbo:
    '30123b392a734040a24456c7466be34680f64294ff37a8fa28bceb1ccdd818ddc21fe9af32f2984ef97d6dfe628bff4ba4fc3cb9f635cdec34dfdf37eecf3af8be39fdac34fe962bfb7e21f46617eb500edf3f08d02f05be2102a91601920b017a0403',
  gray: '000000080808101010181818202020282828303030383838404040484848505050585858606060686868707070787878808080888888909090989898a0a0a0a8a8a8b0b0b0b8b8b8c0c0c0c8c8c8d0d0d0d8d8d8e0e0e0e8e8e8f0f0f0f8f8f8ffffff',
  coolwarm:
    '3b4cc0445acc4e68d85875e16282ea6c8ff1779af782a6fb8db0fe98b9ffa3c2feaec9fcb9d0f9c3d5f4ccd9edd5dbe5dddcdce5d8d1ecd3c5f1ccb8f5c4acf7ba9ff7b093f6a586f4987af08b6eeb7d62e46e56dd5f4bd44e41ca3b37be242eb40426',
};

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

export interface Palette {
  name: PaletteName;
  /** 256 colors as r, g, b bytes. */
  rgb: Uint8Array;
  /** 256 opaque colors packed for writing into ImageData through a Uint32Array view. */
  packed: Uint32Array;
  /** 256 CSS colors. */
  css: string[];
}

const cache = new Map<string, Palette>();

export function isPalette(name: unknown): name is PaletteName {
  return typeof name === 'string' && (PALETTES as readonly string[]).includes(name);
}

/** Packs r, g, b, a bytes into the Uint32 that ImageData's bytes read as on this machine. */
export function pack(r: number, g: number, b: number, a = 255): number {
  return LITTLE_ENDIAN ? ((a << 24) | (b << 16) | (g << 8) | r) >>> 0 : ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
}

/** The palette by name; unknown names fall back to viridis. */
export function palette(name: string | undefined): Palette {
  const key: PaletteName = isPalette(name) ? name : 'viridis';
  let p = cache.get(key);
  if (p) return p;
  const hex = STOPS[key];
  const stops = hex.length / 6;
  const rgb = new Uint8Array(256 * 3);
  const packed = new Uint32Array(256);
  const css: string[] = [];
  for (let i = 0; i < 256; i++) {
    const x = (i / 255) * (stops - 1);
    const lo = Math.min(Math.floor(x), stops - 2);
    const f = x - lo;
    const channel = (k: number): number => {
      const a = parseInt(hex.slice(lo * 6 + k * 2, lo * 6 + k * 2 + 2), 16);
      const b = parseInt(hex.slice((lo + 1) * 6 + k * 2, (lo + 1) * 6 + k * 2 + 2), 16);
      return Math.round(a + (b - a) * f);
    };
    const r = channel(0);
    const g = channel(1);
    const b = channel(2);
    rgb[i * 3] = r;
    rgb[i * 3 + 1] = g;
    rgb[i * 3 + 2] = b;
    packed[i] = pack(r, g, b);
    css.push(`rgb(${r},${g},${b})`);
  }
  p = { name: key, rgb, packed, css };
  cache.set(key, p);
  return p;
}

/** A CSS linear-gradient of the palette (left = low), for legends. */
export function paletteGradient(name: string | undefined): string {
  const p = palette(name);
  const parts: string[] = [];
  for (let i = 0; i <= 8; i++) parts.push(`${p.css[Math.round((i / 8) * 255)]} ${(i / 8) * 100}%`);
  return `linear-gradient(to right, ${parts.join(', ')})`;
}

/**
 * Where `value` falls between `lo` and `hi`, as a palette index 0..255; -1 for NaN (drawn as "no data"). In a
 * degenerate range (every value the same, or vmin >= vmax) values above it get the top color, the rest the bottom.
 */
export function paletteIndex(value: number, lo: number, hi: number): number {
  if (Number.isNaN(value)) return -1;
  if (!(hi > lo)) return value > hi ? 255 : 0;
  const f = (value - lo) / (hi - lo);
  return f <= 0 ? 0 : f >= 1 ? 255 : (f * 255 + 0.5) | 0;
}

/** A running min/max over the values a channel has shown, for numbers without vmin/vmax. */
export class RunningRange {
  min = Infinity;
  max = -Infinity;

  add(values: ArrayLike<number>): void {
    let lo = this.min;
    let hi = this.max;
    for (let i = 0; i < values.length; i++) {
      const v = values[i]!;
      // NaN never compares true; infinities are left out.
      if (v < lo && v !== -Infinity) lo = v;
      if (v > hi && v !== Infinity) hi = v;
    }
    this.min = lo;
    this.max = hi;
  }

  addOne(value: number): void {
    if (!Number.isFinite(value)) return;
    if (value < this.min) this.min = value;
    if (value > this.max) this.max = value;
  }

  get empty(): boolean {
    return this.min > this.max;
  }

  /**
   * `[lo, hi]`: vmin/vmax where given, else what has been seen. With only one of them given, the seen bound is
   * kept on the right side of it (lo <= vmax, hi >= vmin), so the range never turns inside out.
   */
  resolve(vmin?: number, vmax?: number): [number, number] {
    let lo = vmin ?? (this.empty ? 0 : this.min);
    let hi = vmax ?? (this.empty ? 1 : this.max);
    if (vmin === undefined && vmax !== undefined) lo = Math.min(lo, vmax);
    if (vmax === undefined && vmin !== undefined) hi = Math.max(hi, vmin);
    return [lo, hi];
  }
}
