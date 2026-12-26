import type { SimulationVersion } from '@/api/types';

/** Test helpers for versions. Not imported by application code. */

/** Version `number` (id `v<number>`), locked unless `overrides` says otherwise. */
export function version(
  number: number,
  overrides: Partial<SimulationVersion> = {}
): SimulationVersion {
  return {
    id: `v${number}`,
    versionNumber: number,
    isLocked: true,
    isPublished: overrides.isLocked ?? true,
    dataFiles: [],
    createdAtUtc: `2026-12-0${number}T10:00:00Z`,
    lastUpdatedAtUtc: `2026-12-0${number}T10:00:00Z`,
    ...overrides,
  };
}
