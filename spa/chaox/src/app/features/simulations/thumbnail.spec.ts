import { provideTestChaox } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { SimulationStore } from '@/core/stores';
import type { Run, SimulationDetail } from '@/api/types';
import { PLAYER_MODULE, type PlayerModule } from './run-export';
import { MAX_THUMBNAIL_BYTES, ThumbnailService } from './thumbnail';

const settle = () => new Promise((resolve) => setTimeout(resolve));
const THUMBNAIL = {
  url: '/api/simulations/sim-1/thumbnail?v=0123456789abcdef',
  sha256: 'ab'.repeat(32),
};

/** A stand-in for @chaox/player: PNGs of the sizes given, in turn (bytes per call). */
function fakeModule(sizes: number[] = [1000], kinds = ['spatial', 'chart']) {
  const calls: Record<string, unknown>[] = [];
  const players: {
    container: HTMLElement;
    loaded: unknown[];
    destroyed: boolean;
    frame: number;
  }[] = [];
  class Player {
    readonly state;
    readonly panels = kinds.map((kind) => ({ kind }));
    constructor(container: HTMLElement) {
      this.state = { container, loaded: [] as unknown[], destroyed: false, frame: -1 };
      players.push(this.state);
    }
    async loadRecording(source: unknown) {
      this.state.loaded.push(source);
    }
    async seekStep(step: number) {
      this.state.frame = step / 10;
    }
    async exportImage(options: Record<string, unknown>) {
      const size = sizes[Math.min(calls.length, sizes.length - 1)]!;
      calls.push(options);
      return new Blob([new Uint8Array(size)], { type: 'image/png' });
    }
    destroy() {
      this.state.destroyed = true;
    }
  }
  const module = {
    Player,
    recordingFromFiles: (files: Record<string, ArrayBuffer>) => ({ files }),
  } as unknown as PlayerModule;
  return {
    calls,
    players,
    provider: { provide: PLAYER_MODULE, useValue: () => Promise.resolve(module) },
  };
}

function setup(fake = fakeModule(), savedRuns = true) {
  TestBed.configureTestingModule({
    providers: [provideTestChaox({ settings: { runs: { saved: savedRuns } } }), fake.provider],
  });
  return {
    thumbnails: TestBed.inject(ThumbnailService),
    store: TestBed.inject(SimulationStore),
    http: TestBed.inject(HttpTestingController),
    fake,
  };
}

const simulation = (overrides: Partial<SimulationDetail> = {}) =>
  ({
    id: 'sim-1',
    canEdit: true,
    isPublic: false,
    thumbnail: null,
    versions: [],
    ...overrides,
  }) as unknown as SimulationDetail;

describe('ThumbnailService', () => {
  it("draws the recording's last frame off screen, at the largest size under the cap", async () => {
    const { thumbnails, fake } = setup(fakeModule([MAX_THUMBNAIL_BYTES + 1, MAX_THUMBNAIL_BYTES]));
    const png = await thumbnails.render({} as never);
    expect(png.size).toBe(MAX_THUMBNAIL_BYTES);
    expect(fake.calls).toEqual([
      expect.objectContaining({ width: 800, height: 500, panels: 'spatial' }),
      expect.objectContaining({ width: 640, height: 400, panels: 'spatial' }),
    ]);
    // No frame is given: the player draws the last one. The player is off screen, and gone afterwards.
    expect(fake.calls.every((options) => options['frame'] === undefined)).toBe(true);
    expect(fake.players[0]!.destroyed).toBe(true);
    expect(fake.players[0]!.container.isConnected).toBe(false);
  });

  it('keeps charts and value cards for runs without a spatial panel', async () => {
    const { thumbnails, fake } = setup(fakeModule([1000], ['chart', 'value']));
    await thumbnails.render({} as never);
    expect(fake.calls).toEqual([expect.objectContaining({ panels: 'all' })]);
  });

  it('gives up when even the smallest size is over the cap', async () => {
    const { thumbnails, fake } = setup(fakeModule([MAX_THUMBNAIL_BYTES + 1]));
    await expect(thumbnails.render({} as never)).rejects.toThrow(/too much detail/);
    expect(fake.calls).toHaveLength(3);
  });

  it("uploads the frame of a run at a step as the simulation's picture, and the store shows it", async () => {
    const { thumbnails, store, http, fake } = setup();
    const run = { id: 'run-1', simulationId: 'sim-1', hasRecording: true } as Run;
    store.loadSimulation('sim-1').subscribe();
    http.expectOne('/api/simulations/sim-1').flush(simulation());

    const set = thumbnails.setFromRun(simulation({ isPublic: true }), run, 30);
    await settle();
    expect(fake.calls).toEqual([expect.objectContaining({ frame: 3 })]);
    const put = http.expectOne('/api/simulations/sim-1/thumbnail?expectedPublic=true');
    expect(put.request.method).toBe('PUT');
    expect(put.request.headers.get('Content-Type')).toBe('image/png');
    expect(put.request.body).toBeInstanceOf(Blob);
    put.flush(THUMBNAIL);
    await set;
    expect(store.currentSimulation()?.thumbnail).toEqual(THUMBNAIL);
  });

  it('sets one automatically only for an editor of a private simulation without one, once', async () => {
    const { thumbnails, http, fake } = setup();
    const source = vi.fn(async () => ({}) as never);

    await thumbnails.auto(simulation({ canEdit: false }), source);
    await thumbnails.auto(simulation({ thumbnail: THUMBNAIL }), source);
    await thumbnails.auto(simulation({ isPublic: true }), source);
    await thumbnails.auto(null, source);
    expect(source).not.toHaveBeenCalled();

    const first = thumbnails.auto(simulation(), source);
    await settle();
    http.expectOne('/api/simulations/sim-1/thumbnail?expectedPublic=false').flush(THUMBNAIL);
    await first;
    await thumbnails.auto(simulation(), source);
    expect(source).toHaveBeenCalledTimes(1);
    expect(fake.calls).toHaveLength(1);
    http.verify();
  });

  it('is quiet when it fails, and does nothing without storage', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { thumbnails, http } = setup();
    const failing = thumbnails.auto(simulation(), async () => ({}) as never);
    await settle();
    http
      .expectOne('/api/simulations/sim-1/thumbnail?expectedPublic=false')
      .flush({}, { status: 503, statusText: 'Unavailable' });
    await expect(failing).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();

    TestBed.resetTestingModule();
    const off = setup(fakeModule(), false);
    const source = vi.fn(async () => ({}) as never);
    await off.thumbnails.auto(simulation({ id: 'sim-2' }), source);
    expect(source).not.toHaveBeenCalled();
  });
});
