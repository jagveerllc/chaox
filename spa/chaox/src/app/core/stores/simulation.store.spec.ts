import { provideTestChaox } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SimulationStore } from './simulation.store';
import type { SimulationDetail, ParamJSON } from '@/api/types';

describe('SimulationStore', () => {
  let store: SimulationStore;
  let httpMock: HttpTestingController;

  const mockSimulationDetail: SimulationDetail = {
    id: 'sim-1',
    workspaceId: 'ws-1',
    workspaceSlug: 'acme',
    role: 'Member',
    canEdit: true,
    createdByUserId: 'user-1',
    name: 'Test Simulation',
    description: 'A test simulation',
    createdAtUtc: '2025-01-01T00:00:00Z',
    isPublic: true,
    thumbnail: null,
    currentSourceCode: 'def setup(): pass',
    currentParamsSchema: [{ name: 'n', kind: 'integer', default: 3 }],
    currentRuntimeVersion: '0.3.0',
    readme: '',
    versions: [],
  };

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideTestChaox(), SimulationStore],
    });

    store = TestBed.inject(SimulationStore);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
  });

  // ===========================================================================
  // INITIAL STATE
  // ===========================================================================

  describe('Initial State', () => {
    it('should be created', () => {
      expect(store).toBeTruthy();
    });

    it('should have no current simulation', () => {
      expect(store.currentSimulation()).toBeNull();
    });

    it('should not be saving', () => {
      expect(store.saving()).toBe(false);
    });
  });

  // ===========================================================================
  // COMPUTED STATE
  // ===========================================================================

  describe('Computed State', () => {
    it('should compute currentSourceCode as empty when no simulation', () => {
      expect(store.currentSourceCode()).toBe('');
    });
  });

  // ===========================================================================
  // DETAIL ACTIONS
  // ===========================================================================

  describe('Detail Actions', () => {
    it('does not reload a previous model when publish completes after navigation', () => {
      store.loadSimulation('sim-1').subscribe();
      httpMock.expectOne('/api/simulations/sim-1').flush(mockSimulationDetail);
      store.publishVersion('sim-1', {}).subscribe();
      const publish = httpMock.expectOne('/api/simulations/sim-1/versions');
      store.loadSimulation('sim-2').subscribe();
      httpMock.expectOne('/api/simulations/sim-2').flush({ ...mockSimulationDetail, id: 'sim-2' });
      publish.flush(null);
      httpMock.expectNone('/api/simulations/sim-1');
      expect(store.currentSimulation()?.id).toBe('sim-2');
    });

    it('should load simulation by id', () => {
      store.loadSimulation('sim-1').subscribe((simulation) => {
        expect(simulation).toEqual(mockSimulationDetail);
      });

      expect(store.detailLoading()).toBe(true);

      const req = httpMock.expectOne('/api/simulations/sim-1');
      req.flush(mockSimulationDetail);

      expect(store.detailLoading()).toBe(false);
      expect(store.currentSimulation()).toEqual(mockSimulationDetail);
      expect(store.currentSourceCode()).toBe('def setup(): pass');
    });

    it('should handle load simulation error', () => {
      store.loadSimulation('sim-not-found').subscribe((simulation) => {
        expect(simulation).toBeNull();
      });

      const req = httpMock.expectOne('/api/simulations/sim-not-found');
      req.error(new ProgressEvent('error'), { status: 404 });

      expect(store.detailLoading()).toBe(false);
      expect(store.detailError()).toBeTruthy();
    });

    it('should update source code', () => {
      // First load a simulation
      store.loadSimulation('sim-1').subscribe();
      httpMock.expectOne('/api/simulations/sim-1').flush(mockSimulationDetail);

      // Then update source code
      const newCode = 'def setup():\n    pass';
      store.updateSourceCode('sim-1', newCode).subscribe((success) => {
        expect(success).toBe(true);
      });

      expect(store.saving()).toBe(true);

      const req = httpMock.expectOne('/api/simulations/sim-1/current');
      expect(req.request.method).toBe('PUT');
      expect(req.request.body).toEqual({ sourceCode: newCode });
      req.flush(null);

      expect(store.saving()).toBe(false);
      expect(store.currentSourceCode()).toBe(newCode);
      // The stored schema described the old source.
      expect(store.currentSimulation()?.currentParamsSchema).toBeNull();
    });

    it('sends the parameter schema the runtime read from the saved source', () => {
      store.loadSimulation('sim-1').subscribe();
      httpMock.expectOne('/api/simulations/sim-1').flush(mockSimulationDetail);
      const schema: ParamJSON[] = [{ name: 'speed', kind: 'number', default: 2, min: 0 }];

      store
        .updateSourceCode('sim-1', 'import chaox as cx', {
          paramsSchema: schema,
          runtimeVersion: '0.3.1',
        })
        .subscribe();

      const req = httpMock.expectOne('/api/simulations/sim-1/current');
      expect(req.request.body).toEqual({
        sourceCode: 'import chaox as cx',
        paramsSchema: schema,
        runtimeVersion: '0.3.1',
      });
      req.flush(null);
      expect(store.currentSimulation()?.currentParamsSchema).toEqual(schema);
      expect(store.currentSimulation()?.currentRuntimeVersion).toBe('0.3.1');
    });

    it('keeps the stored schema when the saved source is unchanged', () => {
      store.loadSimulation('sim-1').subscribe();
      httpMock.expectOne('/api/simulations/sim-1').flush(mockSimulationDetail);

      store.updateSourceCode('sim-1', mockSimulationDetail.currentSourceCode).subscribe();
      httpMock.expectOne('/api/simulations/sim-1/current').flush(null);

      expect(store.currentSimulation()?.currentParamsSchema).toEqual(
        mockSimulationDetail.currentParamsSchema
      );
    });

    it('shows what changed about the open simulation, and leaves another one alone', () => {
      const thumbnail = { url: '/api/simulations/sim-1/thumbnail?v=1', sha256: 'a'.repeat(64) };
      store.loadSimulation('sim-1').subscribe();
      httpMock.expectOne('/api/simulations/sim-1').flush(mockSimulationDetail);

      store.patchCurrent('sim-2', { name: 'Another' });
      store.patchCurrent('sim-1', { thumbnail });
      expect(store.currentSimulation()).toEqual({ ...mockSimulationDetail, thumbnail });
    });
  });
});
