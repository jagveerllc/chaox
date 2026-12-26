/** How the player lays out panels from a channel index (CONTRACTS.md C2 ChannelIndex). */

import type { ChannelIndex, ChannelInfo, Measured } from './types';

export type SpatialKind = 'points' | 'network' | 'grid' | 'shapes';

export interface ChartSpec {
  /** `group:<name>` for a group, `metric:<name>` for an ungrouped metric. */
  id: string;
  title: string;
  group: string | null;
  /** Metric names, in index order. */
  series: string[];
  /** Unit per series (null when not given). */
  units: (string | null)[];
  /** What was measured, per series (null when nothing was). */
  measured: (Measured | null)[];
}

/** A bar chart: a cx.bars or cx.histogram channel. */
export interface BarsSpec {
  /** `channel:<name>`. */
  id: string;
  /** The channel's name. */
  title: string;
  channel: string;
}

export interface Layout {
  spatial: { name: string; kind: SpatialKind; layers?: string[] }[];
  charts: (ChartSpec | BarsSpec)[];
  values: string[];
  /** Channels of kinds this player doesn't know; listed, not drawn. */
  other: { name: string; kind: string }[];
}

/** The most channels the player lays out (C1 allows 64 per run); the rest are counted and noted. */
export const MAX_CHANNELS = 256;

/** The most measured values of a metric that are drawn (C1 allows 5,000 per run). */
export const MAX_MEASURED = 5_000;

/** A metric's measured values when they are what they should be: as many finite numbers as times. */
export function measuredOf(value: unknown): Measured | null {
  if (typeof value !== 'object' || value === null) return null;
  const { t, values } = value as Partial<Measured>;
  if (!Array.isArray(t) || !Array.isArray(values)) return null;
  if (t.length === 0 || t.length !== values.length || t.length > MAX_MEASURED) return null;
  return t.every(Number.isFinite) && values.every(Number.isFinite) ? { t: [...t], values: [...values] } : null;
}

/** `items[name]` when it's the index's own entry (a name like "constructor" is not Object.prototype's). */
export function itemOf(index: ChannelIndex, name: string): ChannelInfo | undefined {
  const items = index.items;
  if (typeof items !== 'object' || items === null || !Object.hasOwn(items, name)) return undefined;
  const info = items[name];
  return typeof info === 'object' && info !== null && typeof info.kind === 'string' ? info : undefined;
}

/** Channel names in index order: `order` first, then any item it leaves out. */
export function channelNames(index: ChannelIndex): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  const order = Array.isArray(index.order) ? index.order : [];
  const keys = typeof index.items === 'object' && index.items !== null ? Object.keys(index.items) : [];
  for (const name of [...order, ...keys]) {
    if (typeof name === 'string' && !seen.has(name) && itemOf(index, name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

/**
 * A channel index built up name by name (from frames, metric rows, newer indexes) in O(1) per name, keeping at
 * most `max` channels; names beyond that are counted in `dropped`.
 */
export class IndexBuilder {
  private readonly order: string[] = [];
  private readonly items = new Map<string, ChannelInfo>();
  private readonly ignored = new Set<string>();
  version = 0;

  constructor(readonly max = MAX_CHANNELS) {}

  get size(): number {
    return this.items.size;
  }

  /** Names left out because the index was full. */
  get dropped(): number {
    return this.ignored.size;
  }

  has(name: string): boolean {
    return this.items.has(name);
  }

  get(name: string): ChannelInfo | undefined {
    return this.items.get(name);
  }

  /** Adds a channel, or updates a known one with `info`. False when the name is left out (the index is full). */
  add(name: string, info: ChannelInfo): boolean {
    const known = this.items.get(name);
    if (known) {
      const merged = { ...known, ...info };
      if (Object.entries(merged).some(([k, v]) => known[k] !== v)) {
        this.items.set(name, merged);
        this.version++;
      }
      return true;
    }
    if (this.items.size >= this.max) {
      this.ignored.add(name);
      return false;
    }
    this.order.push(name);
    this.items.set(name, { ...info });
    this.version++;
    return true;
  }

  /** Adds every channel of an index. */
  merge(index: ChannelIndex): void {
    for (const name of channelNames(index)) this.add(name, itemOf(index, name)!);
  }

  /** The index as C2 ChannelIndex (its items object has no prototype, so any name is a plain key). */
  toIndex(): ChannelIndex {
    const items = Object.create(null) as ChannelIndex['items'];
    for (const [name, info] of this.items) items[name] = { ...info };
    return { order: [...this.order], items };
  }
}

/**
 * The layout for an index: one panel per spatial channel, one chart per metric group (metrics without a group get
 * a chart each) and per bars channel, a card per value channel. Charts appear where their first channel does.
 */
export function layoutFromIndex(index: ChannelIndex): Layout {
  const layout: Layout = { spatial: [], charts: [], values: [], other: [] };
  const groups = new Map<string, ChartSpec>();
  for (const name of channelNames(index)) {
    const info: ChannelInfo = itemOf(index, name)!;
    const kind = info.kind;
    if (kind === 'points' || kind === 'network' || kind === 'grid' || kind === 'shapes') {
      // Layers can only refer to an earlier base panel. Missing or malformed references
      // (including self references and cycles) degrade to independent panels.
      const base =
        (kind === 'points' || kind === 'shapes') && typeof info['layer_on'] === 'string'
          ? layout.spatial.find((p) => p.name === info['layer_on'])
          : undefined;
      if (base) (base.layers ??= []).push(name);
      else layout.spatial.push({ name, kind });
    } else if (kind === 'metric') {
      const group = typeof info.group === 'string' && info.group !== '' ? info.group : null;
      const unit = typeof info.unit === 'string' && info.unit !== '' ? info.unit : null;
      const measured = measuredOf(info.measured);
      if (group === null) {
        layout.charts.push({
          id: `metric:${name}`,
          title: name,
          group: null,
          series: [name],
          units: [unit],
          measured: [measured],
        });
        continue;
      }
      let chart = groups.get(group);
      if (!chart) {
        chart = { id: `group:${group}`, title: group, group, series: [], units: [], measured: [] };
        groups.set(group, chart);
        layout.charts.push(chart);
      }
      chart.series.push(name);
      chart.units.push(unit);
      chart.measured.push(measured);
    } else if (kind === 'bars') {
      layout.charts.push({ id: `channel:${name}`, title: name, channel: name });
    } else if (kind === 'value') {
      layout.values.push(name);
    } else {
      layout.other.push({ name, kind: String(kind) });
    }
  }
  return layout;
}
