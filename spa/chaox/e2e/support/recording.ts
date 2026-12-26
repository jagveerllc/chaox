import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, type APIRequestContext } from '@playwright/test';

const FIXTURE = resolve(process.cwd(), '../../player/test/fixtures/interop/boids');

/** A recording written by the runtime's own `chaox run` (the player's interop fixture), by path. */
export const RECORDING: Record<string, Buffer> = Object.fromEntries(
  readdirSync(FIXTURE, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => [path.slice(FIXTURE.length + 1).replaceAll('\\', '/'), readFileSync(path)])
);

/** The simulation the recording is of. */
export const RECORDED_SIMULATION = RECORDING['sim.py']!.toString('utf8');

/** Uploads the recording as a saved browser run, as the editor's Save run does, and returns the run's ID. */
export async function uploadRecording(
  api: APIRequestContext,
  simulationId: string
): Promise<string> {
  const response = await api.post(`/api/simulations/${simulationId}/runs/upload`, {
    multipart: Object.fromEntries(
      Object.entries(RECORDING).map(([path, buffer]) => [
        path,
        { name: path.split('/').pop()!, mimeType: 'application/octet-stream', buffer },
      ])
    ),
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { id: string }).id;
}
