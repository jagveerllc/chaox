import type { Settings } from '@/core/settings';
import { provideTestChaox } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpEventType } from '@angular/common/http';
import { HttpTestingController } from '@angular/common/http/testing';
import { ToastService } from '@jagveerllc/platform/ui';
import type { DataFile } from '@/api/types';
import { DataFilesStore } from './data-files.store';
import { FilesPanelComponent } from './files-panel.component';
import { dataFile, settle } from './data-files.testing';

const LIMITS = { maxFileBytes: 1000, maxFiles: 3, maxTotalBytes: 2000 };

async function render(
  files: DataFile[] = [],
  inputs: {
    editable?: boolean;
    isPublic?: boolean;
    notice?: string | null;
    missing?: string | null;
  } = { editable: true },
  data: Partial<Settings['data']> = {}
) {
  TestBed.configureTestingModule({
    imports: [FilesPanelComponent],
    providers: [provideTestChaox({ settings: { data } }), DataFilesStore],
  });
  const store = TestBed.inject(DataFilesStore);
  const http = TestBed.inject(HttpTestingController);
  const toast = TestBed.inject(ToastService);
  store.bind('sim-1', null);
  const fixture = TestBed.createComponent(FilesPanelComponent);
  for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
  fixture.detectChanges();
  if (store.enabled) {
    http.expectOne('/api/simulations/sim-1/data').flush({ files, limits: LIMITS });
    await settle();
  }
  const element = fixture.nativeElement as HTMLElement;
  const update = async () => {
    await settle();
    // Web Crypto can finish after Angular is stable. Wait for the verified bytes.
    await vi.waitFor(() => {
      expect(fixture.componentInstance.previewState()?.state).not.toBe('loading');
      expect(fixture.componentInstance.downloading().size).toBe(0);
    });
    TestBed.tick();
    fixture.detectChanges();
  };
  await update();
  const $ = <T extends HTMLElement = HTMLElement>(testId: string, root: ParentNode = element) =>
    root.querySelector<T>(`[data-testid="${testId}"]`);
  const all = (testId: string) =>
    Array.from(element.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));
  const item = (name: string) =>
    element.querySelector<HTMLElement>(`[data-testid="file-item"][data-name="${name}"]`)!;
  const puts = () => http.match((r) => r.method === 'PUT');
  /** Chooses files with the Upload button's input. */
  const pick = async (chosen: File[], input = $<HTMLInputElement>('file-input')!) => {
    Object.defineProperty(input, 'files', { configurable: true, value: chosen });
    input.dispatchEvent(new Event('change'));
    await update();
  };
  const confirm = async () => {
    $('confirm')!.click();
    await update();
  };
  return {
    fixture,
    component: fixture.componentInstance,
    store,
    http,
    toast,
    element,
    update,
    $,
    all,
    item,
    puts,
    pick,
    confirm,
  };
}

const fileOf = (name: string, content: string) => new File([content], name);

describe('FilesPanelComponent', () => {
  it("lists the version's files with their size and upload time, and copies the line that reads one", async () => {
    const a = (await dataFile('cities.csv', 'city,pop\n')).file;
    const b = (await dataFile('notes.txt', 'hello', '2026-11-04T09:30:00Z')).file;
    const view = await render([b, a]);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    expect(view.all('file-item').map((li) => li.dataset['name'])).toEqual([
      'cities.csv',
      'notes.txt',
    ]);
    expect(view.item('cities.csv').textContent).toContain('9 B');
    expect(view.item('notes.txt').textContent).toContain('Nov 4');
    expect(view.$('files-summary')!.textContent).toContain('2 of 3 files · 14 B of 2 KB');

    const copy = view.$('copy-code', view.item('cities.csv'))!;
    expect(copy.textContent).toContain('Copy cx.data("cities.csv")');
    copy.click();
    await view.update();
    expect(writeText).toHaveBeenCalledWith('cx.data("cities.csv")');
  });

  it('says when there are no files yet', async () => {
    const view = await render([]);
    expect(view.$('no-files')!.textContent).toContain('No data files yet.');
  });

  it('explains that the server has no storage for files, and asks for none', async () => {
    const view = await render([], { editable: true }, { enabled: false });
    expect(view.$('files-disabled')!.textContent).toContain('no storage for data files');
    expect(view.$('upload-files')).toBeNull();
    view.http.verify();
  });

  it('is read-only for those who may not change the files, and says only published files are public', async () => {
    const a = (await dataFile('a.csv', 'x')).file;
    const view = await render([a], {
      editable: false,
      isPublic: true,
      notice: 'This version is published, so its files are locked.',
    });

    expect(view.$('files-public')!.textContent).toContain('Anyone can download published files');
    expect(view.$('files-read-only')!.textContent).toContain('locked');
    for (const testId of [
      'upload-files',
      'file-input',
      'drop-zone',
      'replace-file',
      'delete-file',
    ]) {
      expect(view.$(testId)).toBeNull();
    }
    expect(view.$('download-file', view.item('a.csv'))).not.toBeNull();
    expect(view.$('preview-file', view.item('a.csv'))).not.toBeNull();
  });

  describe('uploads', () => {
    it('checks the chosen files first, then uploads those that pass one at a time, with progress', async () => {
      const view = await render([]);
      const good = fileOf('cities.csv', 'city,pop\nOslo,1\n');
      const second = fileOf('b.json', '{}');
      await view.pick([
        fileOf('my data.csv', 'x'),
        good,
        second,
        fileOf('big.bin', 'x'.repeat(1001)),
      ]);

      const states = () =>
        view.all('upload-item').map((li) => [li.dataset['name'], li.dataset['state']]);
      expect(states()).toEqual([
        ['my data.csv', 'refused'],
        ['cities.csv', 'uploading'],
        ['b.json', 'waiting'],
        ['big.bin', 'refused'],
      ]);
      expect(view.element.textContent).toContain('Rename it, for example to "my_data.csv"');
      expect(view.element.textContent).toContain('a data file may be at most 1000 B');

      const [put] = view.puts();
      expect(put.request.url).toBe('/api/simulations/sim-1/data/cities.csv');
      expect(put.request.body).toBe(good);
      expect(put.request.headers.get('Content-Type')).toBe('application/octet-stream');
      expect(put.request.reportProgress).toBe(true);
      put.event({ type: HttpEventType.UploadProgress, loaded: 8, total: 16 });
      await view.update();
      const progress = view.element.querySelector('[role="progressbar"]')!;
      expect(progress.getAttribute('aria-valuenow')).toBe('50');
      expect(progress.getAttribute('aria-label')).toBe('Uploading cities.csv');

      const stored = (await dataFile('cities.csv', 'city,pop\nOslo,1\n')).file;
      put.flush(stored);
      await view.update();
      expect(view.store.files()).toEqual([stored]);
      const [next] = view.puts();
      expect(next.request.url).toBe('/api/simulations/sim-1/data/b.json');
      next.flush((await dataFile('b.json', '{}')).file);
      await view.update();

      // Done: the uploaded ones leave the list of uploads; the refused ones stay until dismissed.
      expect(states()).toEqual([
        ['my data.csv', 'refused'],
        ['big.bin', 'refused'],
      ]);
      expect(view.all('file-item').map((li) => li.dataset['name'])).toEqual([
        'b.json',
        'cities.csv',
      ]);
      view.$('dismiss-upload')!.click();
      await view.update();
      expect(states()).toEqual([['big.bin', 'refused']]);
      view.http.verify();
    });

    it("refuses files beyond the version's limits on the number and the total", async () => {
      const files = [(await dataFile('a', 'x'.repeat(900))).file, (await dataFile('b', 'x')).file];
      const view = await render(files);
      await view.pick([fileOf('c', 'x'.repeat(900)), fileOf('d', 'x')]);

      // c fits the count (3) and the total (1801 B); d would be a fourth file.
      expect(view.all('upload-item').map((li) => li.dataset['state'])).toEqual([
        'uploading',
        'refused',
      ]);
      expect(view.element.textContent).toContain('at most 3 data files');
      expect(view.puts()).toHaveLength(1);
    });

    it("shows the server's reason when an upload fails, and goes on with the next", async () => {
      const view = await render([]);
      await view.pick([fileOf('a.csv', 'x'), fileOf('b.csv', 'y')]);

      view
        .puts()[0]
        .flush(
          { type: 'limit-reached', detail: 'This version already holds 100 MB of data files.' },
          { status: 409, statusText: 'Conflict' }
        );
      await view.update();
      const failed = view.element.querySelector<HTMLElement>(
        '[data-testid="upload-item"][data-name="a.csv"]'
      )!;
      expect(failed.dataset['state']).toBe('failed');
      expect(failed.textContent).toContain('This version already holds 100 MB of data files.');
      expect(view.puts()[0].request.url).toBe('/api/simulations/sim-1/data/b.csv');
    });

    it('asks before replacing a file, and uploads nothing when the answer is no', async () => {
      const a = (await dataFile('a.csv', 'x')).file;
      const view = await render([a]);
      await view.pick([fileOf('a.csv', 'new'), fileOf('b.csv', 'y')]);

      expect(view.element.querySelector('[role="alertdialog"]')!.textContent).toContain(
        'Replace a.csv?'
      );
      expect(view.puts()).toEqual([]);
      view.element.querySelector<HTMLButtonElement>('[role="alertdialog"] .btn-ghost')!.click();
      await view.update();
      expect(view.element.querySelector('[role="alertdialog"]')).toBeNull();
      expect(view.all('upload-item')).toEqual([]);
      expect(view.puts()).toEqual([]);

      await view.pick([fileOf('a.csv', 'new')]);
      await view.confirm();
      expect(view.puts().map((r) => r.request.url)).toEqual(['/api/simulations/sim-1/data/a.csv']);
    });

    it("replaces one file with a chosen one, under the file's own name", async () => {
      const a = (await dataFile('cities.csv', 'x')).file;
      const view = await render([a]);
      const input = view.$<HTMLInputElement>('replace-input')!;
      const click = vi.spyOn(input, 'click').mockImplementation(() => undefined);

      view.$('replace-file', view.item('cities.csv'))!.click();
      expect(click).toHaveBeenCalled();
      const chosen = fileOf('cities-2026.csv', 'city\n');
      await view.pick([chosen], input);
      expect(view.element.querySelector('[role="alertdialog"]')!.textContent).toContain(
        'Replace cities.csv?'
      );
      await view.confirm();

      const [put] = view.puts();
      expect(put.request.url).toBe('/api/simulations/sim-1/data/cities.csv');
      expect(put.request.body).toBe(chosen);
    });

    it('takes files dropped on the tab, but not folders', async () => {
      const view = await render([]);
      const info = vi.spyOn(view.toast, 'info');
      const dropped = fileOf('a.csv', 'x');
      const folder = fileOf('folder', '');
      const transfer = {
        types: ['Files'],
        files: [dropped, folder],
        items: [
          { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false }) },
          { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }) },
        ],
        dropEffect: 'none',
      };
      const drag = (type: string) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'dataTransfer', { value: transfer });
        view.element.dispatchEvent(event);
        return event;
      };

      expect(drag('dragover').defaultPrevented).toBe(true);
      await view.update();
      expect(view.$('drop-zone')!.className).toContain('bg-accent-soft');
      expect(drag('drop').defaultPrevented).toBe(true);
      await view.update();

      expect(view.puts().map((r) => r.request.body)).toEqual([dropped]);
      expect(info).toHaveBeenCalledWith(
        "Folders can't be uploaded; drop the files in them instead."
      );
      expect(view.$('drop-zone')!.className).not.toContain('bg-accent-soft');
    });

    it('cancels the upload under way and those waiting', async () => {
      const view = await render([]);
      await view.pick([fileOf('a.csv', 'x'), fileOf('b.csv', 'y')]);
      const [put] = view.puts();

      view.$('cancel-uploads')!.click();
      await view.update();

      expect(put.cancelled).toBe(true);
      expect(view.all('upload-item')).toEqual([]);
      expect(view.puts()).toEqual([]);
    });
  });

  it('offers to upload a file the code reads and the version lacks, under its name', async () => {
    const a = (await dataFile('a.csv', 'x')).file;
    const view = await render([a], { editable: true, missing: 'cities.csv' });
    const input = view.$<HTMLInputElement>('replace-input')!;
    vi.spyOn(input, 'click').mockImplementation(() => undefined);

    expect(view.$('files-missing')!.textContent).toContain(
      "The code reads cities.csv, which this version doesn't have."
    );
    view.$('upload-missing')!.click();
    const chosen = fileOf('Cities 2026.csv', 'city\n');
    await view.pick([chosen], input);

    const [put] = view.puts();
    expect(put.request.url).toBe('/api/simulations/sim-1/data/cities.csv');
    expect(put.request.body).toBe(chosen);
    put.flush((await dataFile('cities.csv', 'city\n')).file);
    await view.update();
    expect(view.$('files-missing')).toBeNull();
  });

  it("doesn't call a file missing when the version has it, or offer an upload when read-only", async () => {
    const a = (await dataFile('a.csv', 'x')).file;
    const present = await render([a], { editable: true, missing: 'a.csv' });
    expect(present.$('files-missing')).toBeNull();
    TestBed.resetTestingModule();
    const readOnly = await render([a], { editable: false, missing: 'b.csv' });
    expect(readOnly.$('files-missing')!.textContent).toContain('b.csv');
    expect(readOnly.$('upload-missing')).toBeNull();
  });

  it('deletes a file once confirmed', async () => {
    const a = (await dataFile('a.csv', 'x')).file;
    const view = await render([a]);

    view.$('delete-file', view.item('a.csv'))!.click();
    await view.update();
    expect(view.element.querySelector('[role="alertdialog"]')!.textContent).toContain(
      'Code that reads it with cx.data("a.csv") fails from now on.'
    );
    await view.confirm();
    const request = view.http.expectOne('/api/simulations/sim-1/data/a.csv');
    expect(request.request.method).toBe('DELETE');
    request.flush(null, { status: 204, statusText: 'No Content' });
    await view.update();

    expect(view.store.files()).toEqual([]);
    expect(view.element.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('keeps a file whose delete failed, and says why', async () => {
    const a = (await dataFile('a.csv', 'x')).file;
    const view = await render([a]);
    const warning = vi.spyOn(view.toast, 'warning');

    view.$('delete-file', view.item('a.csv'))!.click();
    await view.update();
    await view.confirm();
    view.http
      .expectOne('/api/simulations/sim-1/data/a.csv')
      .flush(
        { type: 'version-locked', detail: 'This version is published.' },
        { status: 409, statusText: 'Conflict' }
      );
    await view.update();

    expect(view.store.files()).toEqual([a]);
    expect(warning).toHaveBeenCalledWith('This version is published.', 6000);
  });

  it('downloads a file with the API, under its own name', async () => {
    const { file, bytes } = await dataFile('a.csv', 'city\n');
    const view = await render([file]);
    const created: Blob[] = [];
    const createObjectURL = vi.fn((blob: Blob) => {
      created.push(blob);
      return 'blob:x';
    });
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      expect(this.download).toBe('a.csv');
    });

    view.$('download-file', view.item('a.csv'))!.click();
    view.http.expectOne('/api/simulations/sim-1/data/a.csv').flush(bytes);
    await view.update();

    expect(click).toHaveBeenCalled();
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.readAsText(created[0]);
    });
    expect(text).toBe('city\n');
    click.mockRestore();
  });

  describe('previews', () => {
    it('shows a CSV as a table of its first rows, as text', async () => {
      const csv = 'name,note\nOslo,<img src=x onerror="alert(1)">\n';
      const { file, bytes } = await dataFile('cities.csv', csv);
      const view = await render([file]);

      view.$('preview-file', view.item('cities.csv'))!.click();
      view.http.expectOne('/api/simulations/sim-1/data/cities.csv').flush(bytes);
      await view.update();

      const table = view.$('preview-table')!;
      expect(Array.from(table.querySelectorAll('th')).map((th) => th.textContent)).toEqual([
        'name',
        'note',
      ]);
      expect(Array.from(table.querySelectorAll('td')).map((td) => td.textContent)).toEqual([
        'Oslo',
        '<img src=x onerror="alert(1)">',
      ]);
      expect(table.querySelector('img')).toBeNull();
      expect(view.$('preview-file', view.item('cities.csv'))!.textContent).toContain(
        'Hide preview'
      );
    });

    it('shows the first lines of a text file, and fetches it once', async () => {
      const { file, bytes } = await dataFile('notes.txt', 'line 1\n<b>line 2</b>\n');
      const view = await render([file]);
      const preview = view.$('preview-file', view.item('notes.txt'))!;

      preview.click();
      view.http.expectOne('/api/simulations/sim-1/data/notes.txt').flush(bytes);
      await view.update();
      expect(view.$('preview-text')!.textContent).toBe('line 1\n<b>line 2</b>');
      expect(view.$('preview-text')!.querySelector('b')).toBeNull();

      preview.click();
      await view.update();
      expect(view.$('file-preview')).toBeNull();
      preview.click();
      await view.update();
      expect(view.$('preview-text')).not.toBeNull();
      view.http.verify();
    });

    it("says when a file has no preview, and when it couldn't be loaded", async () => {
      const npy = { name: 'grid.npy', size: 3, sha256: 'a'.repeat(64), uploadedAtUtc: '' };
      const csv = { name: 'gone.csv', size: 3, sha256: 'b'.repeat(64), uploadedAtUtc: '' };
      const view = await render([npy, csv]);

      view.$('preview-file', view.item('grid.npy'))!.click();
      view.http.expectOne('/api/simulations/sim-1/data/grid.npy').flush(new ArrayBuffer(3), {
        headers: { ETag: `"${npy.sha256}"` },
      });
      await view.update();
      // The bytes' sha256 doesn't match the made-up one: the preview says so.
      expect(view.$('file-preview')!.textContent).toContain('changed on the server');

      view.$('preview-file', view.item('gone.csv'))!.click();
      view.http
        .expectOne('/api/simulations/sim-1/data/gone.csv')
        .flush(null, { status: 404, statusText: 'Not Found' });
      await view.update();
      expect(view.$('file-preview')!.textContent).toContain(
        "gone.csv couldn't be loaded: This wasn't found."
      );
    });

    it('says a NumPy file has no preview, and how to read it', async () => {
      const { file, bytes } = await dataFile('grid.npy', 'xyz');
      const view = await render([file]);

      view.$('preview-file', view.item('grid.npy'))!.click();
      view.http.expectOne('/api/simulations/sim-1/data/grid.npy').flush(bytes);
      await view.update();

      expect(view.$('preview-none')!.textContent).toContain('np.load(cx.data("grid.npy"))');
    });
  });
});
