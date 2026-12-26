/**
 * Recordings written by the chaox runtime's CLI (test/fixtures/interop, made by scripts/interop-fixtures.sh)
 * decode completely: run.json, every chunk, metrics.csv and logs.jsonl.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeChunk, forEachMetricRow, parseLogsJsonl, readRunJson } from '../../src';
import type { ChannelPayload } from '../../src';

const dir = join(import.meta.dirname, '../fixtures/interop');
const names = existsSync(dir) ? readdirSync(dir).filter((n) => existsSync(join(dir, n, 'run.json'))) : [];

describe.skipIf(names.length === 0)('recordings from the chaox runtime', () => {
  it.each(names)('%s decodes', async (name) => {
    const read = (path: string) => readFileSync(join(dir, name, path));
    const raw = JSON.parse(read('run.json').toString('utf8'));
    const info = readRunJson(raw);
    expect(info.status).toBe('completed');
    let frames = 0;
    const kinds = new Set<string>();
    for (const chunk of info.chunks) {
      const decoded = await decodeChunk(read(chunk.file));
      expect(decoded).toHaveLength(chunk.frames);
      expect(decoded[0]!.step).toBe(chunk.firstStep);
      expect(decoded.at(-1)!.step).toBe(chunk.lastStep);
      for (const frame of decoded) {
        expect(frame.metrics).toBeUndefined(); // recorded frames keep metrics in metrics.csv
        for (const [channel, payload] of Object.entries(frame.channels) as [string, ChannelPayload][]) {
          expect(info.channels.items[channel]?.kind).toBe(payload.kind);
          kinds.add(payload.kind);
        }
      }
      frames += decoded.length;
    }
    expect(frames).toBe(raw.frames.count);
    expect(kinds.size).toBeGreaterThan(0);
    const metricNames = new Set<string>();
    const csv = read(info.metricsFile!).toString('utf8');
    expect(forEachMetricRow(csv, (_, __, name) => metricNames.add(name), info)).toBe(raw.metrics.rows);
    expect(metricNames).toEqual(new Set(raw.metrics.names));
    expect(parseLogsJsonl(read(info.logsFile!).toString('utf8'))).toHaveLength(raw.logs.entries);
  });
});
