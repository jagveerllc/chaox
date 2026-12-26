import { answered, provideTestChaox } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import {
  HttpErrorResponse,
  HttpEventType,
  HttpHeaderResponse,
  HttpHeaders,
} from '@angular/common/http';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ApiService } from './api.service';
import type { SimulationSummary, SimulationDetail } from '@/api/types';
import { listPage } from '@/api/types.testing';

describe('ApiService', () => {
  let service: ApiService;
  let httpMock: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideTestChaox(), ApiService],
    });
    service = TestBed.inject(ApiService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
  });

  // ===========================================================================
  // SIMULATIONS
  // ===========================================================================

  describe('Simulations API', () => {
    it('should list simulations', () => {
      const mockSimulations: SimulationSummary[] = [
        {
          id: '1',
          workspaceId: 'ws-1',
          createdByUserId: 'user-1',
          name: 'Test Simulation',
          createdAtUtc: '2025-01-01T00:00:00Z',
          versionCount: 1,
          publishedVersionCount: 1,
          isPublic: true,
        },
      ];

      service.listSimulations().subscribe(({ items, nextCursor }) => {
        expect(items).toEqual(mockSimulations);
        expect(nextCursor).toBe('c2');
      });

      const req = httpMock.expectOne('/api/simulations');
      expect(req.request.method).toBe('GET');
      req.flush(listPage(mockSimulations, 'c2'));
    });

    it("should list a workspace's simulations, a page after a cursor", () => {
      service.listWorkspaceSimulations('acme', { cursor: 'c2', limit: 10 }).subscribe();
      httpMock.expectOne('/api/workspaces/acme/simulations?cursor=c2&limit=10').flush(listPage([]));
    });

    it('should get simulation by id', () => {
      const mockSimulation: SimulationDetail = {
        id: 'sim-123',
        workspaceId: 'ws-1',
        workspaceSlug: 'acme',
        role: 'Member',
        canEdit: true,
        createdByUserId: 'user-1',
        name: 'Bouncing Ball',
        description: 'A bouncing ball simulation',
        createdAtUtc: '2025-01-01T00:00:00Z',
        defaultRunSettings: undefined,
        isPublic: true,
        thumbnail: null,
        currentSourceCode: 'def setup(): pass',
        readme: '',
        versions: [],
      };

      service.getSimulation('sim-123').subscribe((simulation) => {
        expect(simulation.id).toBe('sim-123');
        expect(simulation.name).toBe('Bouncing Ball');
      });

      const req = httpMock.expectOne('/api/simulations/sim-123');
      expect(req.request.method).toBe('GET');
      req.flush(mockSimulation);
    });

    it('should create a simulation in a workspace', () => {
      const createRequest = {
        name: 'New Simulation',
        sourceCode: 'def setup(): pass',
        isPublic: false,
      };

      service.createSimulation('acme', createRequest).subscribe((response) => {
        expect(response.id).toBe('new-sim-id');
      });

      const req = httpMock.expectOne('/api/workspaces/acme/simulations');
      expect(req.request.method).toBe('POST');
      expect(req.request.body).toEqual(createRequest);
      req.flush({ id: 'new-sim-id' });
    });

    it('should update simulation visibility', () => {
      service.updateSimulationVisibility('sim-123', { isPublic: true }).subscribe();

      const req = httpMock.expectOne('/api/simulations/sim-123/visibility');
      expect(req.request.method).toBe('PUT');
      expect(req.request.body).toEqual({ isPublic: true });
      req.flush(null);
    });

    it('should delete simulation', () => {
      service.deleteSimulation('sim-123').subscribe();

      const req = httpMock.expectOne('/api/simulations/sim-123');
      expect(req.request.method).toBe('DELETE');
      req.flush(null);
    });
  });

  // ===========================================================================
  // RUNS AND CHECKS
  // ===========================================================================

  describe('Runs API', () => {
    it('creates a quick run with the editor source and run settings', () => {
      service
        .createRun('sim-123', {
          kind: 'quick',
          source: 'print(1)',
          steps: 10,
          dt: 0.5,
          seed: 7,
          params: { n: 3 },
        })
        .subscribe((run) => expect(run.id).toBe('run-1'));

      const req = httpMock.expectOne('/api/simulations/sim-123/runs');
      expect(req.request.method).toBe('POST');
      expect(req.request.body).toEqual({
        kind: 'quick',
        source: 'print(1)',
        steps: 10,
        dt: 0.5,
        seed: 7,
        params: { n: 3 },
      });
      req.flush({ id: 'run-1' });
    });

    it('lists, reads, cancels and deletes runs', () => {
      service.listRuns('sim-123').subscribe();
      service.getRun('run-1').subscribe();
      service.cancelRun('run-1').subscribe();
      service.deleteRun('run-1').subscribe();

      const list = httpMock.expectOne((r) => r.url === '/api/simulations/sim-123/runs');
      expect(list.request.params.keys()).toEqual([]);
      list.flush(listPage([]));
      httpMock.expectOne({ method: 'GET', url: '/api/runs/run-1' }).flush({});
      httpMock.expectOne({ method: 'POST', url: '/api/runs/run-1/cancel' }).flush({});
      httpMock.expectOne({ method: 'DELETE', url: '/api/runs/run-1' }).flush(null);
    });

    it('filters run lists on the server, and names runs', () => {
      service
        .listRuns('sim-123', {
          cursor: 'c2',
          limit: 20,
          status: ['failed', 'error'],
          kind: ['quick', 'batch'],
          origin: ['web'],
          q: '  base ',
        })
        .subscribe();
      const list = httpMock.expectOne((r) => r.url === '/api/simulations/sim-123/runs');
      expect(list.request.params.get('cursor')).toBe('c2');
      expect(list.request.params.get('limit')).toBe('20');
      expect(list.request.params.get('status')).toBe('failed,error');
      expect(list.request.params.get('kind')).toBe('quick,batch');
      expect(list.request.params.get('origin')).toBe('web');
      expect(list.request.params.get('q')).toBe('base');
      list.flush(listPage([]));

      service.listRuns('sim-123', { status: [], q: '   ' }).subscribe();
      const unfiltered = httpMock.expectOne((r) => r.url === '/api/simulations/sim-123/runs');
      expect(unfiltered.request.params.keys()).toEqual([]);
      unfiltered.flush(listPage([]));

      service.listWorkspaceRuns('acme', { scratch: true, origin: ['mcp'], q: 'x' }).subscribe();
      const scratch = httpMock.expectOne((r) => r.url === '/api/workspaces/acme/runs');
      expect(scratch.request.params.get('scratch')).toBe('true');
      expect(scratch.request.params.get('origin')).toBe('mcp');
      expect(scratch.request.params.get('q')).toBe('x');
      scratch.flush(listPage([]));

      service.updateRun('run-1', { name: 'Baseline', note: null }).subscribe();
      const patch = httpMock.expectOne({ method: 'PATCH', url: '/api/runs/run-1' });
      expect(patch.request.body).toEqual({ name: 'Baseline', note: null });
      patch.flush({});
    });

    it('fetches a recording file as bytes', () => {
      const bytes = new Uint8Array([31, 139]).buffer;
      service.getRunFile('run-1', 'frames/000000.cxf.gz').subscribe((data) => {
        expect(new Uint8Array(data)).toEqual(new Uint8Array([31, 139]));
      });

      const req = httpMock.expectOne('/api/runs/run-1/files/frames/000000.cxf.gz');
      expect(req.request.responseType).toBe('arraybuffer');
      req.flush(bytes);
    });

    it('fetches a recording file as text when it is small enough', () => {
      const answers: (string | null)[] = [];
      service.getRunFileText('run-1', 'llm.jsonl', 100).subscribe((text) => answers.push(text));

      const req = httpMock.expectOne('/api/runs/run-1/files/llm.jsonl');
      expect(req.request.responseType).toBe('text');
      expect(req.request.reportProgress).toBe(true);
      req.event(
        new HttpHeaderResponse({
          status: 200,
          headers: new HttpHeaders({ 'Content-Length': '12' }),
        })
      );
      req.event({ type: HttpEventType.DownloadProgress, loaded: 12, total: 12 });
      req.flush('{"i": 0}\n');
      expect(answers).toEqual(['{"i": 0}\n']);
    });

    it('stops downloading a text file that is too large, from its Content-Length or as it arrives', () => {
      const answers: (string | null)[] = [];
      service.getRunFileText('run-1', 'llm.jsonl', 100).subscribe((text) => answers.push(text));
      const declared = httpMock.expectOne('/api/runs/run-1/files/llm.jsonl');
      declared.event(
        new HttpHeaderResponse({
          status: 200,
          headers: new HttpHeaders({ 'Content-Length': '101' }),
        })
      );
      expect(answers).toEqual([null]);
      expect(declared.cancelled).toBe(true);

      service.getRunFileText('run-1', 'llm.jsonl', 100).subscribe((text) => answers.push(text));
      const streamed = httpMock.expectOne('/api/runs/run-1/files/llm.jsonl');
      streamed.event(new HttpHeaderResponse({ status: 200 }));
      streamed.event({ type: HttpEventType.DownloadProgress, loaded: 60 });
      expect(answers).toEqual([null]);
      streamed.event({ type: HttpEventType.DownloadProgress, loaded: 120 });
      expect(answers).toEqual([null, null]);
      expect(streamed.cancelled).toBe(true);

      service.getRunFileText('run-1', 'llm.jsonl', 4).subscribe((text) => answers.push(text));
      httpMock.expectOne('/api/runs/run-1/files/llm.jsonl').flush('more than four');
      expect(answers).toEqual([null, null, null]);
    });

    it("passes on a text file's errors", async () => {
      const errors: number[] = [];
      service.getRunFileText('run-1', 'llm.jsonl', 100).subscribe({
        error: (error: HttpErrorResponse) => errors.push(error.status),
      });
      httpMock
        .expectOne('/api/runs/run-1/files/llm.jsonl')
        .flush('{"title":"Not Found"}', { status: 404, statusText: 'Not Found' });
      await answered();
      expect(errors).toEqual([404]);
    });

    it('uploads a browser run as multipart form data', () => {
      const form = new FormData();
      form.append('run.json', new Blob(['{}']), 'run.json');
      service.uploadRun('sim-123', form).subscribe();

      const req = httpMock.expectOne('/api/simulations/sim-123/runs/upload');
      expect(req.request.method).toBe('POST');
      expect(req.request.body).toBe(form);
      req.flush({ id: 'run-2' });
    });

    it('checks a simulation on the server', () => {
      service.checkSimulation('sim-123', { source: 'x = 1' }).subscribe((result) => {
        expect(result.ok).toBe(false);
      });

      const req = httpMock.expectOne('/api/simulations/sim-123/check');
      expect(req.request.body).toEqual({ source: 'x = 1' });
      req.flush({ ok: false, problems: [{ severity: 'error', message: 'NameError', line: 1 }] });
    });

    it("lists a workspace's scratch runs", () => {
      service.listWorkspaceRuns('my team', { scratch: true, cursor: 'c2', limit: 10 }).subscribe();
      const req = httpMock.expectOne((r) => r.url === '/api/workspaces/my%20team/runs');
      expect(req.request.method).toBe('GET');
      expect(req.request.params.get('scratch')).toBe('true');
      expect(req.request.params.get('cursor')).toBe('c2');
      expect(req.request.params.get('limit')).toBe('10');
      req.flush(listPage([]));

      service.listWorkspaceRuns('acme').subscribe();
      const all = httpMock.expectOne((r) => r.url === '/api/workspaces/acme/runs');
      expect(all.request.params.has('scratch')).toBe(false);
      all.flush(listPage([]));
    });
  });

  describe('Data files API (C16)', () => {
    it('lists a version, or the current one without a version', () => {
      service.listDataFiles('sim-1', 3).subscribe();
      const versioned = httpMock.expectOne((r) => r.url === '/api/simulations/sim-1/data');
      expect(versioned.request.params.get('version')).toBe('3');
      versioned.flush({ files: [], limits: {} });

      service.listDataFiles('sim-1', null).subscribe();
      const current = httpMock.expectOne((r) => r.url === '/api/simulations/sim-1/data');
      expect(current.request.params.keys()).toEqual([]);
      current.flush({ files: [], limits: {} });
    });

    it("fetches a file's bytes with its response, for the ETag", () => {
      service.getDataFile('sim-1', 'cities.csv', 2).subscribe((response) => {
        expect(response.headers.get('ETag')).toBe('"abc"');
        expect(response.body?.byteLength).toBe(3);
      });
      const req = httpMock.expectOne((r) => r.url === '/api/simulations/sim-1/data/cities.csv');
      expect(req.request.responseType).toBe('arraybuffer');
      expect(req.request.params.get('version')).toBe('2');
      req.flush(new Uint8Array([1, 2, 3]).buffer, { headers: { ETag: '"abc"' } });
    });

    it('uploads raw bytes with progress, and deletes, in the editable version', () => {
      const body = new Blob(['city,pop\n']);
      const events: HttpEventType[] = [];
      service.putDataFile('sim-1', 'a b.csv', body).subscribe((event) => events.push(event.type));
      const put = httpMock.expectOne('/api/simulations/sim-1/data/a%20b.csv');
      expect(put.request.method).toBe('PUT');
      expect(put.request.body).toBe(body);
      expect(put.request.headers.get('Content-Type')).toBe('application/octet-stream');
      expect(put.request.reportProgress).toBe(true);
      put.event({ type: HttpEventType.UploadProgress, loaded: 4, total: 9 });
      put.flush({ name: 'a b.csv' });
      expect(events).toContain(HttpEventType.UploadProgress);
      expect(events).toContain(HttpEventType.Response);

      service.deleteDataFile('sim-1', 'cities.csv').subscribe();
      httpMock
        .expectOne({ method: 'DELETE', url: '/api/simulations/sim-1/data/cities.csv' })
        .flush(null);
    });
  });
});
