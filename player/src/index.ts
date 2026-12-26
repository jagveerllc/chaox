/**
 * @chaox/player: a framework-free player for Chaox runs (CONTRACTS.md C8).
 *
 * Live: `player.reset(meta)`, then `player.pushFrame(decodeFrame(header, buffers))` per step.
 * Replay: `await player.loadRecording(recordingFromUrl('/runs/abc/'))` or `recordingFromFiles({...})`.
 */

export { Player, REPLAY_FPS, SPEEDS } from './player';
export type { LoadRecordingOptions, Playback, PlayerError, PlayerOptions, PlayerState, Theme } from './player';
export { decodeChunk, decodeCxf, decodeFrame, DEFAULT_MAX_CHUNK_BYTES } from './decode';
export type { BufferInput, ChunkOptions } from './decode';
export { forEachMetricRow, parseLogsJsonl, parseMetricsCsv } from './parse';
export { checkRecordingPath, recordingFromFiles, recordingFromUrl } from './source';
export type { FilesSourceOptions, UrlSourceOptions } from './source';
export { readRunJson } from './replay';
export type { ChunkInfo, RunInfo } from './replay';
export { layoutFromIndex } from './layout';
export type { BarsSpec, ChartSpec, Layout } from './layout';
export { PALETTES, palette, paletteIndex } from './palette';
export type { PaletteName } from './palette';
export { AbortError, FormatError } from './errors';
export { EXPORT_LIMITS, exportPanels } from './export/plan';
export type { ExportPanel, ExportPanels, ExportProgress, ExportVideoOptions, VideoFormat } from './export/plan';
export { UnsupportedError, exportFormats } from './export/video';
export type { ExportImageOptions } from './export/image';
export { exportRecording } from './export/zip';
export type { ExportRecordingOptions } from './export/zip';
export type { HistoryLimits } from './store';
export type * from './types';
