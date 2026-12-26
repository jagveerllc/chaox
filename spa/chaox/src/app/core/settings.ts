import { type PlatformConfig, platformConfigToken } from '@jagveerllc/platform/config';
import type { AiModel } from '@jagveerllc/platform/shell';

/** Chaox's own part of `GET /api/config`: what this installation has. A workspace's plan can allow less. */
export interface Settings {
  ai: {
    /** The models people can choose from, the default first. None: this installation has no AI. */
    models: AiModel[];
  };
  runs: {
    /** Server runs and checks work. */
    onServer: boolean;
    /** Runs in the browser can be saved, and recordings played. */
    saved: boolean;
    /** A quick run's fixed time limit. */
    quickTimeLimitSeconds: number;
    maxCpuMillicores: number;
    maxMemoryMb: number;
    maxTimeLimitSeconds: number;
    /** The largest recording of a browser run that can be saved. */
    maxUploadBytes: number;
    /** The most runs (points × seeds) in one sweep. */
    maxSweepRuns: number;
  };
  /** Files that a simulation reads with `cx.data(name)`. */
  data: {
    enabled: boolean;
    maxFileBytes: number;
    /** The most files one version may have. */
    maxFiles: number;
    /** The most bytes one version's files may have together. */
    maxTotalBytes: number;
  };
  /** The player page: a path of the app, or a URL when it has an origin of its own. */
  player: { url: string };
}

export const APP_CONFIG = platformConfigToken<Settings>();

/** Agents can start runs of code that isn't a saved simulation: over MCP, or as Chaox AI. */
export function agentRunsEnabled(config: PlatformConfig<Settings>): boolean {
  const { ai, runs } = config.settings;
  return runs.onServer && (config.customization.features['mcp'] !== false || ai.models.length > 0);
}
