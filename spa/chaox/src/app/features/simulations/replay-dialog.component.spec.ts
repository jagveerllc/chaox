import { provideTestChaox } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpHeaderResponse, HttpHeaders } from '@angular/common/http';
import { HttpTestingController } from '@angular/common/http/testing';
import { fakePlayerPages } from '@/player/player.testing';
import type { Run, SimulationDetail } from '@/api/types';
import { ReplayDialogComponent } from './replay-dialog.component';
import { ThumbnailService } from './thumbnail';

const settle = () => new Promise((resolve) => setTimeout(resolve));
// Uint8Array.from: a buffer of this realm (the HTTP testing backend checks instanceof ArrayBuffer).
const bytes = (text: string) => Uint8Array.from(new TextEncoder().encode(text)).buffer;

const RUN = {
  id: 'run-7',
  simulationId: 'sim-1',
  kind: 'quick',
  status: 'completed',
  seed: 3,
  steps: 100,
  stepsCompleted: 100,
  durationSeconds: 2,
  runtimeVersion: '0.3.0',
  error: null,
  hasRecording: true,
} as Run;

function render(run: Run = RUN) {
  TestBed.configureTestingModule({
    imports: [ReplayDialogComponent],
    providers: [provideTestChaox()],
  });
  const fixture = TestBed.createComponent(ReplayDialogComponent);
  fixture.componentRef.setInput('run', run);
  fixture.componentRef.setInput('paramsSchema', [{ name: 'n', kind: 'integer', default: 3 }]);
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  const [page] = fakePlayerPages(element);
  return { fixture, element, page, http: TestBed.inject(HttpTestingController) };
}

describe('ReplayDialogComponent', () => {
  it('makes the frame shown the picture of the simulation, for its editors', async () => {
    const { element, fixture, page } = render();
    const button = () => element.querySelector<HTMLButtonElement>('[data-testid="use-as-picture"]');
    const show = (simulation: Partial<SimulationDetail>) => {
      fixture.componentRef.setInput('simulation', simulation);
      fixture.detectChanges();
    };
    expect(button()).toBeNull();
    show({ id: 'sim-1', canEdit: false });
    expect(button()).toBeNull();
    show({ id: 'another', canEdit: true });
    expect(button()).toBeNull();
    const simulation = { id: 'sim-1', canEdit: true, isPublic: true };
    show(simulation);
    expect(button()!.disabled).toBe(true);
    expect(button()!.title).toContain('Everyone sees');

    page.ready();
    page.say({ type: 'status', status: 'paused', step: 40, t: 4 });
    fixture.detectChanges();
    const set = vi.spyOn(TestBed.inject(ThumbnailService), 'setFromRun').mockResolvedValue();
    button()!.click();
    expect(set).toHaveBeenCalledWith(simulation, RUN, 40);
  });

  it('replays the run lazily: run.json first, then each file the page asks for', async () => {
    const { page, http } = render();

    page.ready();
    expect(page.posted[0]).toEqual({ chaox: 1, type: 'init', mode: 'replay', theme: 'dark' });
    await settle();
    const manifest = http.expectOne('/api/runs/run-7/files/run.json');
    manifest.flush(bytes('{"format":"chaox-run/1","status":"completed","seed":3}'));
    await settle();

    expect(page.last('recording')).toEqual({
      chaox: 1,
      type: 'recording',
      runJson: { format: 'chaox-run/1', status: 'completed', seed: 3 },
      lazy: true,
      params: [{ name: 'n', kind: 'integer', default: 3 }],
    });

    page.say({ type: 'file-request', id: 4, path: 'metrics.csv' });
    await settle();
    const file = http.expectOne('/api/runs/run-7/files/metrics.csv');
    file.flush(bytes('step,t,name,value\n'));
    await settle();

    const answer = page.last('file')!;
    expect(answer).toMatchObject({ id: 4, path: 'metrics.csv' });
    expect(new TextDecoder().decode(answer['data'] as ArrayBuffer)).toBe('step,t,name,value\n');
  });

  it('lists the data files the run read, from its run.json, keeping only well-formed entries', async () => {
    const { page, http, element, fixture } = render();
    page.ready();
    await settle();
    const sha = 'ab'.repeat(32);
    http.expectOne('/api/runs/run-7/files/run.json').flush(
      bytes(
        JSON.stringify({
          format: 'chaox-run/1',
          data: {
            files: [
              { name: 'cities.csv', size: 2048, sha256: sha },
              { name: '<b>x</b>', size: 1, sha256: sha },
              { name: 'grid.npy', size: -1, sha256: sha },
              { name: 'odd.txt', size: 1, sha256: 'not-a-hash' },
            ],
          },
        })
      )
    );
    await settle();
    fixture.detectChanges();

    const files = Array.from(element.querySelectorAll('[data-testid="run-data-file"]'));
    expect(files.map((f) => f.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'cities.csv 2 KB',
    ]);
    expect(files[0].getAttribute('title')).toBe(`sha256 ${sha}`);
  });

  it('lists no data files for a run that read none', async () => {
    const { page, http, element, fixture } = render();
    page.ready();
    await settle();
    http.expectOne('/api/runs/run-7/files/run.json').flush(bytes('{"format":"chaox-run/1"}'));
    await settle();
    fixture.detectChanges();

    expect(element.querySelector('[data-testid="run-data-files"]')).toBeNull();
  });

  describe('model calls (cx.llm)', () => {
    const MANIFEST = {
      format: 'chaox-run/1',
      llm: {
        file: 'llm.jsonl',
        calls: 124,
        input_tokens: 5210,
        output_tokens: 960,
        models: ['stub-small'],
      },
    };
    const entry = (i: number, code?: string) =>
      JSON.stringify({
        i,
        step: 1,
        response: code ? null : 'ok',
        ...(code ? { error: { code, message: 'no' } } : {}),
      });
    const text = (element: HTMLElement, id: string) =>
      element.querySelector(`[data-testid="${id}"]`)?.textContent?.replace(/\s+/g, ' ').trim();

    it("counts the calls that got no answer from run.json's llm.errors", async () => {
      const { page, http, element, fixture } = render();
      page.ready();
      await settle();
      const manifest = {
        ...MANIFEST,
        llm: { ...MANIFEST.llm, errors: { cap: 121, refused: 1, timeout: 1 } },
      };
      http.expectOne('/api/runs/run-7/files/run.json').flush(bytes(JSON.stringify(manifest)));
      await settle();
      fixture.detectChanges();

      expect(text(element, 'run-llm-calls')).toBe('124');
      expect(text(element, 'run-llm-failures')).toBe("121 past the run's cap, 1 refused, 1 failed");
      expect(text(element, 'run-llm-capped')).toBe('capped');
    });

    it('says nothing about failures when llm.errors is empty', async () => {
      const { page, http, element, fixture } = render();
      page.ready();
      await settle();
      http
        .expectOne('/api/runs/run-7/files/run.json')
        .flush(bytes(JSON.stringify({ ...MANIFEST, llm: { ...MANIFEST.llm, errors: {} } })));
      await settle();
      fixture.detectChanges();

      expect(text(element, 'run-llm-calls')).toBe('124');
      expect(element.querySelector('[data-testid="run-llm-failures"]')).toBeNull();
      expect(element.querySelector('[data-testid="run-llm-capped"]')).toBeNull();
    });

    it('shows the calls and tokens from run.json, alone when llm.errors is not well formed', async () => {
      const { page, http, element, fixture } = render();
      page.ready();
      await settle();
      http.expectOne('/api/runs/run-7/files/run.json').flush(bytes(JSON.stringify(MANIFEST)));
      await settle();
      fixture.detectChanges();

      expect(page.last('recording')).toMatchObject({ type: 'recording', runJson: MANIFEST });
      expect(text(element, 'run-llm-calls')).toBe('124');
      // Every call made, which a list's "model calls sent" can be fewer than.
      expect(element.querySelector('[data-testid="run-llm-usage"]')!.textContent).toContain(
        'Calls made'
      );
      expect(text(element, 'run-llm-tokens')).toBe('5,210 in, 960 out');
      expect(text(element, 'run-llm-models')).toBe('stub-small');
      expect(element.querySelector('[data-testid="run-llm-failures"]')).toBeNull();
      expect(element.querySelector('[data-testid="run-llm-capped"]')).toBeNull();
    });

    // The API's `llm` is missing (lists) or null (no calls), and so is run.json's: nothing to show.
    for (const llm of [undefined, null]) {
      it(`shows nothing about model calls for a run that made none (API llm ${llm})`, async () => {
        const { page, http, element, fixture } = render({ ...RUN, llm });
        page.ready();
        await settle();
        http
          .expectOne('/api/runs/run-7/files/run.json')
          .flush(
            bytes(JSON.stringify({ format: 'chaox-run/1', ...(llm === null ? { llm } : {}) }))
          );
        await settle();
        fixture.detectChanges();

        expect(element.querySelector('[data-testid="run-llm-usage"]')).toBeNull();
      });
    }
  });

  it('fetches nothing for a path outside the recording', async () => {
    const { page, http } = render();
    page.ready();
    await settle();
    http.expectOne('/api/runs/run-7/files/run.json').flush(bytes('{"format":"chaox-run/1"}'));
    await settle();

    page.say({ type: 'file-request', id: 5, path: '../../auth/me' });
    await settle();

    http.expectNone(() => true);
    expect(page.last('file')).toMatchObject({ id: 5, error: 'Not a file of this recording.' });
  });

  it("titles the replay with the run's name, and shows its note", () => {
    const { element } = render({ ...RUN, name: 'Baseline', note: 'Slow start.' });
    expect(element.querySelector('h2')?.textContent?.trim()).toBe('Baseline');
    expect(element.querySelector('[data-testid="replay-note"]')?.textContent?.trim()).toBe(
      'Slow start.'
    );
  });

  it('is titled Replay for a run without a name', () => {
    const { element } = render();
    expect(element.querySelector('h2')?.textContent?.trim()).toBe('Replay');
    expect(element.querySelector('[data-testid="replay-note"]')).toBeNull();
  });

  it('handles Escape from the player frame without forwarding other keys', () => {
    const { fixture, page } = render();
    const closed: unknown[] = [];
    fixture.componentInstance.closed.subscribe(() => closed.push(true));
    page.say({ type: 'key', key: 'Enter' });
    expect(closed).toEqual([]);
    page.say({ type: 'key', key: 'Escape' });
    expect(closed).toEqual([true]);
  });

  it('has an Export menu, which Escape closes before the dialog', () => {
    const { element, fixture } = render();
    const closed: unknown[] = [];
    fixture.componentInstance.closed.subscribe(() => closed.push(true));
    element.querySelector<HTMLButtonElement>('[data-testid="export-run"]')!.click();
    fixture.detectChanges();
    expect(element.querySelector('[data-testid="export-menu"]')).not.toBeNull();

    const escape = () =>
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    element.querySelector('[data-testid="export-webm"]')!.dispatchEvent(escape());
    fixture.detectChanges();
    expect(element.querySelector('[data-testid="export-menu"]')).toBeNull();
    expect(closed).toEqual([]);

    document.dispatchEvent(escape());
    expect(closed).toEqual([true]);
  });

  it("says so when the recording can't be loaded", async () => {
    const { page, http, element, fixture } = render();
    page.ready();
    await settle();
    http
      .expectOne('/api/runs/run-7/files/run.json')
      .flush(null, { status: 404, statusText: 'Not Found' });
    await settle();
    fixture.detectChanges();

    expect(element.querySelector('[role="alert"]')?.textContent).toContain(
      "The recording couldn't be loaded: This wasn't found."
    );
    expect(page.sent('recording')).toEqual([]);
  });
});
