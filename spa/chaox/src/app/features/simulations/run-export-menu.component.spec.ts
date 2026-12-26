import { provideTestChaox } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import type { ExportPanel } from '@chaox/player';
import { ToastService } from '@jagveerllc/platform/ui';
import { SimulationStore } from '@/core/stores';
import type { Run, SimulationDetail } from '@/api/types';
import { RunExportMenuComponent, exportError } from './run-export-menu.component';
import { RunExporter, type ExportKind, type ExportOptions } from './run-export';

const settle = () => new Promise((resolve) => setTimeout(resolve));

const RUN = {
  id: '1a2b3c4d-0000-4000-8000-000000000001',
  simulationId: 'sim-1',
  hasRecording: true,
} as Run;

const PANELS: ExportPanel[] = [
  { id: 'channel:agents', kind: 'spatial', title: 'agents', channel: 'points' },
  { id: 'group:agents', kind: 'chart', title: 'agents' },
  { id: 'channel:stats', kind: 'value', title: 'stats' },
];

/** Where the dialog keeps its choice for the stub user (`user-1`). */
const CHOICE_KEY = 'chaox.exportOptions:user-1';

/** A RunExporter whose exports wait until the test settles them. */
class FakeExporter {
  formats: string[] = ['webm', 'gif'];
  calls: { kind: ExportKind; options: ExportOptions }[] = [];
  pending: { resolve: (blob: Blob) => void; reject: (error: unknown) => void } | null = null;
  panelError: Error | null = null;

  videoFormats() {
    return Promise.resolve(this.formats);
  }

  panels() {
    return this.panelError ? Promise.reject(this.panelError) : Promise.resolve(PANELS);
  }

  export(_run: Run, kind: ExportKind, options: ExportOptions) {
    this.calls.push({ kind, options });
    return new Promise<Blob>((resolve, reject) => {
      this.pending = { resolve, reject };
      options.signal?.addEventListener('abort', () =>
        reject(new DOMException('The export was canceled.', 'AbortError'))
      );
    });
  }
}

function render(title: string | null = 'Epidemic') {
  const exporter = new FakeExporter();
  TestBed.configureTestingModule({
    imports: [RunExportMenuComponent],
    providers: [provideTestChaox(), { provide: RunExporter, useValue: exporter }],
  });
  const fixture = TestBed.createComponent(RunExportMenuComponent);
  fixture.componentRef.setInput('run', RUN);
  if (title !== null) fixture.componentRef.setInput('title', title);
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  const update = async () => {
    await settle();
    fixture.detectChanges();
  };
  const $ = (testId: string) => element.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const toast = TestBed.inject(ToastService);
  return { fixture, element, exporter, update, $, toast };
}

/** Catches downloads: the object URL made and the name the link saves it under. */
function catchDownloads() {
  const saved: { name: string; blob: Blob }[] = [];
  const blobs = new Map<string, Blob>();
  const create = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    const url = `blob:test/${blobs.size}`;
    blobs.set(url, blob as Blob);
    return url;
  });
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement
  ) {
    saved.push({ name: this.download, blob: blobs.get(this.href)! });
  });
  return { saved, restore: () => [create, revoke, click].forEach((spy) => spy.mockRestore()) };
}

describe('RunExportMenuComponent', () => {
  it('offers video, GIF, metrics, the recording and Python; MP4 only where the browser encodes it', async () => {
    const view = render();
    view.exporter.formats = ['webm', 'mp4', 'gif'];
    view.$('export-run')!.click();
    view.fixture.detectChanges();
    expect(view.$('export-run')!.getAttribute('aria-expanded')).toBe('true');
    // Before the check: WebM and GIF.
    expect(view.$('export-mp4')).toBeNull();
    await view.update();
    const items = [...view.element.querySelectorAll('[role="menuitem"]')].map((e) =>
      e.getAttribute('data-testid')
    );
    expect(items).toEqual([
      'export-webm',
      'export-mp4',
      'export-gif',
      'export-options',
      'export-csv',
      'export-parquet',
      'export-zip',
      'export-python',
    ]);
  });

  it('says why there is no video where WebCodecs is missing, and still offers the GIF', async () => {
    const view = render();
    view.exporter.formats = ['gif'];
    view.$('export-run')!.click();
    await view.update();
    expect(view.$('export-webm')).toBeNull();
    expect(view.$('export-mp4')).toBeNull();
    expect(view.$('export-gif')).not.toBeNull();
    expect(view.$('video-note')!.textContent).toContain('WebCodecs');
  });

  it('exports, showing progress, and saves the file under the run’s name', async () => {
    const view = render();
    const downloads = catchDownloads();
    try {
      view.$('export-run')!.click();
      view.fixture.detectChanges();
      view.$('export-webm')!.click();
      view.fixture.detectChanges();
      expect(view.$('export-menu')).toBeNull(); // the menu closes
      expect(view.exporter.calls[0]).toMatchObject({
        kind: 'webm',
        options: { title: 'Epidemic' },
      });

      view.exporter.calls[0].options.onProgress!(30, 120);
      view.fixture.detectChanges();
      const bar = view.element.querySelector('[role="progressbar"]')!;
      expect(bar.getAttribute('aria-valuenow')).toBe('30');
      expect(bar.getAttribute('aria-valuemax')).toBe('120');
      expect(view.$('export-progress')!.textContent).toContain('25%');
      expect(view.$('export-run')).toBeNull(); // one export at a time

      view.exporter.pending!.resolve(new Blob(['video'], { type: 'video/webm' }));
      await view.update();
      expect(downloads.saved.map((d) => d.name)).toEqual(['run-1a2b3c4d.webm']);
      expect(view.$('export-progress')).toBeNull();
      expect(view.$('export-run')).not.toBeNull();
    } finally {
      downloads.restore();
    }
  });

  it('cancels: the export stops, nothing is saved, and no error is shown', async () => {
    const view = render();
    const downloads = catchDownloads();
    const error = vi.spyOn(view.toast, 'error');
    try {
      view.$('export-run')!.click();
      view.fixture.detectChanges();
      view.$('export-gif')!.click();
      view.fixture.detectChanges();
      const signal = view.exporter.calls[0].options.signal!;
      view.$('cancel-export')!.click();
      expect(signal.aborted).toBe(true);
      await view.update();
      expect(downloads.saved).toEqual([]);
      expect(error).not.toHaveBeenCalled();
      expect(view.$('export-run')).not.toBeNull();
    } finally {
      downloads.restore();
    }
  });

  it('shows what went wrong when an export fails', async () => {
    const view = render();
    const error = vi.spyOn(view.toast, 'error');
    view.$('export-run')!.click();
    view.fixture.detectChanges();
    view.$('export-parquet')!.click();
    view.exporter.pending!.reject(new Error('Not found.'));
    await view.update();
    expect(error).toHaveBeenCalledWith("The metrics Parquet file couldn't be made: Not found.");
  });

  it('stops an export that is still going when it goes away (the replay closed)', () => {
    const view = render();
    view.$('export-run')!.click();
    view.fixture.detectChanges();
    view.$('export-zip')!.click();
    const signal = view.exporter.calls[0].options.signal!;
    view.fixture.destroy();
    expect(signal.aborted).toBe(true);
  });

  it('shows a Python snippet for the run, with a Copy button and the recording to download', async () => {
    const view = render();
    view.$('export-run')!.click();
    view.fixture.detectChanges();
    view.$('export-python')!.click();
    view.fixture.detectChanges();
    const snippet = view.$('python-snippet')!;
    expect(snippet.getAttribute('role')).toBe('dialog');
    expect(snippet.querySelector('pre')!.textContent).toContain('cx.read_run("run-1a2b3c4d")');
    expect(snippet.querySelector('[data-testid="python-copy"]')).not.toBeNull();
    view.$('python-download')!.click();
    expect(view.exporter.calls.map((c) => c.kind)).toEqual(['zip']);
  });

  it('keeps the menu on screen, wherever the button is', () => {
    const view = render();
    const root = document.documentElement;
    const width = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!;
    Object.defineProperty(root, 'clientWidth', { configurable: true, value: 1000 });
    vi.spyOn(view.element, 'getBoundingClientRect').mockReturnValue({
      left: 800,
      right: 880,
      top: 0,
      bottom: 32,
      width: 80,
      height: 32,
      x: 800,
      y: 0,
      toJSON: () => ({}),
    });
    try {
      view.$('export-run')!.click();
      view.fixture.detectChanges();
      // The 288 px menu would end at 1088: it moves left to end 16 px from the edge (x 696).
      expect(view.$('export-menu')!.style.left).toBe('-104px');
    } finally {
      Object.defineProperty(root, 'clientWidth', width);
    }
  });

  it('closes on Escape and on a click elsewhere', () => {
    const view = render();
    view.$('export-run')!.click();
    view.fixture.detectChanges();
    view
      .$('export-webm')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    view.fixture.detectChanges();
    expect(view.$('export-menu')).toBeNull();

    view.$('export-run')!.click();
    view.fixture.detectChanges();
    view.$('export-menu')!.click(); // inside: stays
    view.fixture.detectChanges();
    expect(view.$('export-menu')).not.toBeNull();
    document.body.click();
    view.fixture.detectChanges();
    expect(view.$('export-menu')).toBeNull();
  });
});

describe('RunExportMenuComponent: options', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  async function openOptions(view: ReturnType<typeof render>) {
    view.$('export-run')!.click();
    await view.update();
    view.$('export-options')!.click();
    await view.update();
    return view.$('export-options-dialog')!;
  }

  const panelBox = (dialog: HTMLElement, id: string) =>
    dialog.querySelector<HTMLInputElement>(`input[data-panel="${id}"]`)!;

  it('starts at the quick defaults: medium size, every panel, the given title', async () => {
    const view = render();
    const dialog = await openOptions(view);
    expect(view.$('export-menu')).toBeNull();
    expect(view.$('export-format-webm')!.getAttribute('aria-pressed')).toBe('true');
    expect(view.$('export-size-medium')!.textContent).toContain('1280 × 720');
    expect(view.$('export-size-medium')!.getAttribute('aria-pressed')).toBe('true');
    expect(PANELS.every((p) => panelBox(dialog, p.id).checked)).toBe(true);
    expect(
      [...dialog.querySelectorAll('[data-testid="export-panels"] li span')].map((span) =>
        span.textContent!.trim()
      )
    ).toEqual(['agents', 'Points', 'agents', 'Chart', 'stats', 'Value']);
    expect((view.$('export-title') as HTMLInputElement).value).toBe('Epidemic');
    expect((view.$('export-title-on') as HTMLInputElement).checked).toBe(true);

    view.$('export-options-submit')!.click();
    await view.update();
    expect(view.$('export-options-dialog')).toBeNull();
    expect(view.exporter.calls).toHaveLength(1);
    expect(view.exporter.calls[0]).toMatchObject({
      kind: 'webm',
      options: { width: 1280, height: 720, panels: null, title: 'Epidemic' },
    });
  });

  it('makes a GIF of another size, some panels and an edited title, and remembers the choice', async () => {
    const view = render();
    const dialog = await openOptions(view);
    view.$('export-format-gif')!.click();
    await view.update();
    // GIF sizes are smaller.
    expect(view.$('export-size-large')!.textContent).toContain('800 × 450');
    view.$('export-size-large')!.click();
    panelBox(dialog, 'group:agents').click();
    const title = view.$('export-title') as HTMLInputElement;
    title.value = '  Flocking, run 3  ';
    title.dispatchEvent(new Event('input'));
    await view.update();
    expect(view.$('export-options-submit')!.textContent).toContain('Export GIF');
    view.$('export-options-submit')!.click();
    await view.update();

    expect(view.exporter.calls[0]).toMatchObject({
      kind: 'gif',
      options: {
        width: 800,
        height: 450,
        panels: ['channel:agents', 'channel:stats'],
        title: 'Flocking, run 3',
      },
    });
    expect(JSON.parse(localStorage.getItem(CHOICE_KEY)!)).toEqual({
      format: 'gif',
      size: 'large',
      title: true,
    });

    // The next time it starts there (the panels and the title text are the run's).
    view.exporter.pending!.resolve(new Blob(['gif']));
    await view.update();
    await openOptions(view);
    expect(view.$('export-format-gif')!.getAttribute('aria-pressed')).toBe('true');
    expect(view.$('export-size-large')!.getAttribute('aria-pressed')).toBe('true');
    expect((view.$('export-title') as HTMLInputElement).value).toBe('Epidemic');
  });

  it("leaves the title out when it is off, and won't make a video without panels", async () => {
    const view = render();
    const dialog = await openOptions(view);
    view.$('export-title-on')!.click();
    await view.update();
    expect((view.$('export-title') as HTMLInputElement).disabled).toBe(true);
    for (const panel of PANELS) panelBox(dialog, panel.id).click();
    await view.update();
    expect(dialog.textContent).toContain('Pick at least one panel.');
    expect((view.$('export-options-submit') as HTMLButtonElement).disabled).toBe(true);

    panelBox(dialog, 'channel:stats').click();
    await view.update();
    view.$('export-options-submit')!.click();
    await view.update();
    expect(view.exporter.calls[0]!.options).toMatchObject({
      panels: ['channel:stats'],
      title: null,
    });
    expect(JSON.parse(localStorage.getItem(CHOICE_KEY)!)).toMatchObject({ title: false });
  });

  it("titles videos with the page's simulation when the run is its, and starts the quick default without one", async () => {
    const view = render(null);
    TestBed.inject(SimulationStore)['patchState']({
      currentSimulation: { id: 'sim-1', name: 'Boids' } as SimulationDetail,
    });
    view.$('export-run')!.click();
    await view.update();
    view.$('export-gif')!.click();
    expect(view.exporter.calls[0]!.options.title).toBe('Boids');
    expect(view.exporter.calls[0]!.options.width).toBeUndefined(); // the player's own default

    TestBed.inject(SimulationStore)['patchState']({
      currentSimulation: { id: 'sim-2', name: 'Other' } as SimulationDetail,
    });
    view.exporter.pending!.resolve(new Blob(['gif']));
    await view.update();
    view.$('export-run')!.click();
    await view.update();
    view.$('export-gif')!.click();
    expect(view.exporter.calls[1]!.options.title).toBeNull();
  });

  it('ignores a stored choice that is not one, or a format this browser lacks', async () => {
    localStorage.setItem(CHOICE_KEY, '{"format":"avi","size":"huge"}');
    const view = render();
    await openOptions(view);
    expect(view.$('export-format-webm')!.getAttribute('aria-pressed')).toBe('true');
    expect(view.$('export-size-medium')!.getAttribute('aria-pressed')).toBe('true');
    view.$('export-options-submit')!.click();
    await view.update();

    localStorage.setItem(CHOICE_KEY, '{"format":"mp4","size":"small","title":false}');
    view.exporter.pending!.resolve(new Blob(['webm']));
    await view.update();
    await openOptions(view); // this browser has WebM and GIF only
    expect(view.$('export-format-webm')!.getAttribute('aria-pressed')).toBe('true');
    expect(view.$('export-size-small')!.getAttribute('aria-pressed')).toBe('true');
    expect((view.$('export-title-on') as HTMLInputElement).checked).toBe(false);
  });

  it("still exports every panel when the run's panels can't be read", async () => {
    const view = render();
    view.exporter.panelError = new Error('Not found.');
    await openOptions(view);
    expect(view.$('export-panels-error')!.textContent).toContain("couldn't be read (Not found.)");
    view.$('export-options-submit')!.click();
    await view.update();
    expect(view.exporter.calls[0]!.options.panels).toBeNull();
  });

  it('closes on Escape, on Cancel and on the backdrop, without exporting', async () => {
    const view = render();
    await openOptions(view);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await view.update();
    expect(view.$('export-options-dialog')).toBeNull();

    const dialog = await openOptions(view);
    [...dialog.querySelectorAll('button')].find((b) => b.textContent!.trim() === 'Cancel')!.click();
    await view.update();
    expect(view.$('export-options-dialog')).toBeNull();

    await openOptions(view);
    view.element.querySelector<HTMLElement>('.dialog-backdrop')!.click();
    await view.update();
    expect(view.$('export-options-dialog')).toBeNull();
    expect(view.exporter.calls).toEqual([]);
  });
});

describe('exportError', () => {
  it("says the browser's or the exporter's reason as is, and names the export otherwise", () => {
    const unsupported = Object.assign(new Error("This browser can't encode H.264."), {
      name: 'UnsupportedError',
    });
    expect(exportError('mp4', unsupported)).toBe("This browser can't encode H.264.");
    expect(exportError('gif', new RangeError('the recording has no frames to show'))).toBe(
      'The recording has no frames to show'
    );
    expect(exportError('zip', new Error('could not read sim.py: Not found.'))).toBe(
      "The recording zip couldn't be made: could not read sim.py: Not found."
    );
  });
});
