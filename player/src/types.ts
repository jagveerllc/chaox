/**
 * Public types: the shapes in CONTRACTS.md C1 (ParamJSON, errors, channels), C3 (frames) and C4 (recordings),
 * as the player sees them after decoding.
 */

/** A parameter's schema (C1 Param JSON). */
export interface ParamJSON {
  name: string;
  kind: 'number' | 'integer' | 'boolean' | 'choice';
  default: unknown;
  min?: number;
  max?: number;
  step?: number;
  options?: unknown[];
  help?: string;
  unit?: string;
  /** Can change while a run goes on (`live=True`). */
  live?: boolean;
}

/** Real numbers to compare a metric with: one value for each time. */
export interface Measured {
  t: number[];
  values: number[];
}

/**
 * One entry of a channel index. Metrics carry `group` and `unit`, and `measured` with cx.measured(); readers ignore
 * fields they don't know.
 */
export interface ChannelInfo {
  kind: string;
  group?: string | null;
  unit?: string | null;
  measured?: Measured;
  [key: string]: unknown;
}

/** C2 ChannelIndex: channel names in the order they were first emitted, and what each one is. */
export interface ChannelIndex {
  order: string[];
  items: Record<string, ChannelInfo>;
}

/** A decoded `$buf` array (C3): little-endian float32 or int32 data with its shape. */
export interface NDArray {
  dtype: 'f32' | 'i32';
  shape: number[];
  data: Float32Array | Int32Array;
}

/** `(xmin, ymin, xmax, ymax)` in world units; y points up. */
export type Bounds = [number, number, number, number];

/** One CSS color, one per item, one number, or one number per item (mapped through `palette`). */
export type ColorSpec = string | string[] | number | NDArray;

export interface PointsPayload {
  kind: 'points';
  /** Shape (n, 2). */
  xy: NDArray;
  color?: ColorSpec;
  /** A radius in pixels, or one per point. */
  size?: number | NDArray;
  /** One text per point, or one for all. */
  label?: string | string[];
  bounds?: Bounds;
  /** How many earlier positions to draw behind each point. */
  trail?: number;
  /** Stable, unique signed 32-bit integer keys, shape (n,). */
  ids?: NDArray;
  /** Heading angle(s) counterclockwise from +x in radians. */
  heading?: number | NDArray;
  /** Neighborhood radius in world units. */
  sight?: number;
  /** Minimum-image distances within a periodic rectangle. */
  wrap?: boolean;
  glyph?: 'station' | 'person';
  /** What x and y measure. With either, the panel is a scatter plot: it has axes, each with a scale of its own. */
  x_label?: string;
  y_label?: string;
  /** Names and #RRGGBB colors that the numbers in `color` index, instead of a palette. */
  states?: string[];
  state_colors?: string[];
  palette?: string;
  vmin?: number;
  vmax?: number;
}

export interface NetworkPayload {
  kind: 'network';
  /** The number of nodes. */
  nodes: number;
  /** Shape (m, 2): node indices, int32. */
  edges: NDArray;
  /** Shape (nodes, 2); without it the player lays the graph out itself. */
  pos?: NDArray;
  color?: ColorSpec;
  size?: number | NDArray;
  /** One text per node, or one for all. */
  labels?: string | string[];
  bounds?: Bounds;
  directed?: boolean;
  /** Names and #RRGGBB colors that the numbers in `color` index, instead of a palette. */
  states?: string[];
  state_colors?: string[];
  palette?: string;
  vmin?: number;
  vmax?: number;
}

export interface GridPayload {
  kind: 'grid';
  /** Shape (rows, cols); row 0 is drawn at the bottom. */
  values: NDArray;
  /** Categorical values index parallel state names and #RRGGBB colors. */
  states?: string[];
  state_colors?: string[];
  bounds?: Bounds;
  vmin?: number;
  vmax?: number;
  palette?: string;
}

/** Lines, arrows and areas in the picture's coordinates (cx.shapes), such as walls or a map. */
export interface ShapesPayload {
  kind: 'shapes';
  /** The number of shapes. */
  shapes: number;
  /**
   * Shape (p, 3), int32: for each line and outline, in order, its shape's index, its first point in `xy` and how it is
   * drawn (0 a line, 1 an arrow, 2 an area). An area's outlines are filled even-odd, so inner ones are holes.
   */
  parts: NDArray;
  /** Shape (n, 2): the points of all parts. */
  xy: NDArray;
  color?: ColorSpec;
  /** The width of lines and outlines in pixels, or one per shape. */
  width?: number | NDArray;
  /** False draws only the outlines of areas. */
  fill?: boolean;
  /** One text per shape. */
  label?: string[];
  bounds?: Bounds;
  /** Names and #RRGGBB colors that the numbers in `color` index, instead of a palette. */
  states?: string[];
  state_colors?: string[];
  palette?: string;
  vmin?: number;
  vmax?: number;
}

/** One bar per number (cx.bars), or per bin of a histogram (cx.histogram). */
export interface BarsPayload {
  kind: 'bars';
  /** Shape (n,); NaN leaves a bar out. */
  values: NDArray;
  /** One name per bar. Without names and edges the bars are numbered from 0. */
  labels?: string[];
  /** Shape (n + 1,), increasing: bar i covers edges[i] to edges[i + 1]. */
  edges?: NDArray;
  /** One CSS color, or one per bar. */
  color?: string | string[];
  /** The ends of the value axis. */
  vmin?: number;
  vmax?: number;
  x_label?: string;
  y_label?: string;
  /** Histograms: how many values are in no bin. */
  outside?: number;
}

export interface ValuePayload {
  kind: 'value';
  value: unknown;
}

/** What one channel emitted in a frame. Payloads of kinds the player doesn't know are kept but not drawn. */
export type ChannelPayload = PointsPayload | NetworkPayload | GridPayload | ShapesPayload | BarsPayload | ValuePayload;

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  step: number;
  t: number;
  level: LogLevel | string;
  message: string;
}

/** One row of metrics.csv; `value` is null when the simulation emitted a non-finite number. */
export interface MetricRow {
  step: number;
  t: number;
  name: string;
  value: number | null;
}

/** A frame (C3) after decoding: the channels one step emitted, plus metrics, logs and changes in live frames. */
export interface Frame {
  step: number;
  t: number;
  channels: Record<string, ChannelPayload>;
  metrics?: [string, number | null][];
  logs?: LogEntry[];
  /** Live frames: the parameters that got a new value from this step on. */
  changed?: Record<string, unknown>;
}

/** C1 SimulationError JSON. */
export interface RunError {
  phase?: string;
  message: string;
  line?: number | null;
  step?: number | null;
  source_line?: string | null;
  traceback?: string | null;
}

export interface RunStatus {
  status: string;
  step?: number;
  t?: number;
  error?: RunError | null;
}

/** What `reset()` lays the player out from. */
export interface RunMeta {
  channels: ChannelIndex;
  /** The parameter schema (C1 Param JSON): the form, with each `default` the "Defaults" button goes back to. */
  params?: ParamJSON[];
  /** The values this run uses, by name: what the form shows at first. A name missing here shows its default. */
  values?: Record<string, unknown>;
  /** `steps`: how many the run is planned to take, or null when it runs until stopped. */
  settings?: { steps?: number | null; dt?: number };
}

export interface ControlEvent {
  action: 'play' | 'pause' | 'step' | 'reset' | 'speed';
  value?: number;
}

/**
 * Where a recording's files come from (C8). Paths are relative to the run directory, e.g. `frames/000000.cxf.gz`.
 * The player passes a signal that aborts when it no longer needs the file (it was destroyed, or loads another run);
 * a source should stop the transfer then and may reject.
 */
export interface RecordingSource {
  runJson(options?: { signal?: AbortSignal }): Promise<object>;
  file(path: string, options?: { signal?: AbortSignal }): Promise<ArrayBuffer>;
}
