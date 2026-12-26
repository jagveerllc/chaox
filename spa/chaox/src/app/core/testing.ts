import {
  type EnvironmentProviders,
  inject,
  makeEnvironmentProviders,
  provideEnvironmentInitializer,
} from '@angular/core';
import { type Workspace, Workspaces } from '@jagveerllc/platform/shell';
import {
  type StubAuthProvider,
  provideTestApp,
  testWorkspace as platformWorkspace,
} from '@jagveerllc/platform/testing';
import type { Settings } from './settings';
import { WorkspaceService } from './workspace.service';

const SETTINGS: Settings = {
  ai: { models: [{ id: 'small', name: 'Small', usageMultiplier: 1, default: true }] },
  runs: {
    onServer: true,
    saved: true,
    quickTimeLimitSeconds: 60,
    maxCpuMillicores: 4000,
    maxMemoryMb: 8192,
    maxTimeLimitSeconds: 3600,
    maxUploadBytes: 30 * 1024 * 1024,
    maxSweepRuns: 10_000,
  },
  data: {
    enabled: true,
    maxFileBytes: 25 * 1024 * 1024,
    maxFiles: 20,
    maxTotalBytes: 100 * 1024 * 1024,
  },
  player: { url: '/player/' },
};

/** A Team that the person owns, with every feature and no limits. */
export function testWorkspace(
  overrides: Partial<Omit<Workspace, 'entitlements'>> & {
    entitlements?: Partial<Workspace['entitlements']>;
  } = {}
): Workspace {
  const { entitlements, ...fields } = overrides;
  return platformWorkspace({
    id: 'ws-1',
    externalId: 'acc-ws-1',
    slug: 'acme',
    name: 'Acme',
    kind: 'Team',
    ...fields,
    entitlements: {
      tier: 'team',
      features: ['ai', 'cloud'],
      ...entitlements,
      limits: {
        members: null,
        simulations: null,
        concurrent_cloud_runs: null,
        max_run_minutes: null,
        run_retention_days: null,
        max_sweep_runs: null,
        ...entitlements?.limits,
      },
    },
  });
}

export interface TestOptions {
  /** What the test changes in an installation that has everything. */
  settings?: { [K in keyof Settings]?: Partial<Settings[K]> };
  /** The instance's `Features:*`. */
  features?: Record<string, boolean>;
  /** Default: someone is signed in. */
  auth?: StubAuthProvider;
  /** Default: one Team. Null: the test answers the request for them. */
  workspaces?: Workspace[] | null;
  /** The open workspace's address. Default: the first one's. */
  current?: string;
}

/** `provideTestApp` with Chaox's settings and an open workspace. */
export function provideTestChaox(options: TestOptions = {}): EnvironmentProviders {
  const { settings = {}, features = {}, workspaces = [testWorkspace()] } = options;
  return makeEnvironmentProviders([
    provideTestApp({
      auth: options.auth,
      config: {
        app: { name: 'Chaox', version: '1.2.3' },
        customization: { instance: { id: 'chaox', productId: 'chaox' }, features },
        settings: {
          ai: { ...SETTINGS.ai, ...settings.ai },
          runs: { ...SETTINGS.runs, ...settings.runs },
          data: { ...SETTINGS.data, ...settings.data },
          player: { ...SETTINGS.player, ...settings.player },
        } satisfies Settings,
      },
    }),
    { provide: Workspaces, useExisting: WorkspaceService },
    provideEnvironmentInitializer(() => {
      if (!workspaces) return;
      const service = inject(WorkspaceService);
      service.setWorkspaces(workspaces);
      const slug = options.current ?? workspaces[0]?.slug;
      if (slug) service.select(slug);
    }),
  ]);
}

/** Lets promises that have been answered continue, also while a test's timers are fake. */
export async function answered(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}
