import { CopyField, Dialog, MenuKeysDirective, ToastService } from '@jagveerllc/platform/ui';
import {
  Component,
  DOCUMENT,
  DestroyRef,
  ElementRef,
  computed,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { errorMessage } from '@jagveerllc/platform/http';
import type { VideoFormat } from '@chaox/player';
import { AuthService } from '@jagveerllc/platform/auth';
import { SimulationStore } from '@/core/stores';
import type { Run } from '@/api/types';
import {
  DEFAULT_CHOICE,
  choiceKey,
  initialChoice,
  readChoice,
  writeChoice,
  type ExportChoice,
} from './export-options';
import { RunExportDialogComponent, type VideoExportRequest } from './run-export-dialog.component';
import {
  RunExporter,
  exportFileName,
  pythonSnippet,
  saveBlob,
  type ExportKind,
  type ExportOptions,
} from './run-export';

interface Item {
  kind: ExportKind;
  label: string;
  hint: string;
}

const VIDEO: Record<VideoFormat, Item> = {
  webm: { kind: 'webm', label: 'Video (WebM)', hint: '1280 × 720, 30 frames a second' },
  mp4: { kind: 'mp4', label: 'Video (MP4)', hint: 'H.264, for slides and players everywhere' },
  gif: { kind: 'gif', label: 'Animated GIF', hint: '640 × 360, up to 600 frames' },
};

const DATA: Item[] = [
  { kind: 'csv', label: 'Metrics (CSV)', hint: 'step, t, name, value' },
  { kind: 'parquet', label: 'Metrics (Parquet)', hint: 'For pandas, Polars, DuckDB, Arrow' },
  { kind: 'zip', label: 'Recording (zip)', hint: 'Every file of the run, for chaox.read_run' },
];

/** What an export is called in its progress line and in errors. */
const LABELS: Record<ExportKind, string> = {
  webm: 'WebM video',
  mp4: 'MP4 video',
  gif: 'GIF',
  csv: 'Metrics CSV',
  parquet: 'Metrics Parquet',
  zip: 'Recording',
};
const NOUNS: Record<ExportKind, string> = {
  webm: 'WebM video',
  mp4: 'MP4 video',
  gif: 'GIF',
  csv: 'metrics CSV',
  parquet: 'metrics Parquet file',
  zip: 'recording zip',
};

/** The menu's width (w-72), to keep it on screen. */
const MENU_WIDTH = 288;

/** A running export: what, and how far (frames or files). */
interface Job {
  kind: ExportKind;
  done: number;
  total: number;
}

let nextMenuId = 0;

/**
 * The Export menu of a saved run (C17): video (WebM, and MP4 where the browser encodes H.264), GIF, metrics as CSV
 * or Parquet, the recording as a zip, and an "Open in Python" snippet. A video item makes the quick default in one
 * click (the player's size, every panel, the simulation's name as the title); "Options…" opens a dialog for the
 * format, size, panels and title, which starts from the user's last choice there. Videos show their progress and can
 * be cancelled. Files are fetched through the API with the user's credentials; see `RunExporter`.
 */
@Component({
  selector: 'app-run-export-menu',
  imports: [MenuKeysDirective, Dialog, CopyField, RunExportDialogComponent],
  host: { class: 'relative inline-flex' },
  template: `
    @if (job(); as running) {
      <div class="flex items-center gap-2" role="status" data-testid="export-progress">
        <span class="spinner spinner-sm text-accent-fg"></span>
        <span class="text-xs text-fg-2">{{ label(running.kind) }}</span>
        @if (running.total > 0) {
          <span
            class="relative h-1.5 w-20 overflow-hidden rounded-full bg-surface-3"
            role="progressbar"
            [attr.aria-label]="label(running.kind) + ' export'"
            aria-valuemin="0"
            [attr.aria-valuemax]="running.total"
            [attr.aria-valuenow]="running.done"
          >
            <span
              class="absolute inset-y-0 left-0 rounded-full bg-accent-fg"
              [style.width.%]="(100 * running.done) / running.total"
            ></span>
          </span>
          <span class="mono text-xs text-fg-3">{{ percent(running) }}%</span>
        }
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          data-testid="cancel-export"
          (click)="cancel()"
        >
          Cancel
        </button>
      </div>
    } @else {
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        aria-haspopup="menu"
        [attr.aria-expanded]="open()"
        [attr.aria-controls]="open() ? menuId : null"
        data-testid="export-run"
        (keydown.arrowdown)="$event.preventDefault(); toggle()"
        (click)="toggle()"
        #trigger
      >
        <svg
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          stroke-width="1.6"
          aria-hidden="true"
        >
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3"
          />
        </svg>
        Export
      </button>
    }

    @if (open()) {
      <div
        class="menu top-full mt-1.5 w-72"
        [class.left-0]="offset() === null && align() === 'left'"
        [class.right-0]="offset() === null && align() === 'right'"
        [style.left.px]="offset()"
        [id]="menuId"
        role="menu"
        [appMenuKeys]="trigger()?.nativeElement ?? null"
        (closeMenu)="close()"
        aria-label="Export"
        data-testid="export-menu"
      >
        <p class="menu-label">Video</p>
        @for (item of videoItems(); track item.kind) {
          <button
            type="button"
            class="menu-item items-start"
            role="menuitem"
            [attr.data-testid]="'export-' + item.kind"
            (click)="start(item.kind)"
          >
            <span class="min-w-0">
              <span class="block text-fg">{{ item.label }}</span>
              <span class="block text-xs text-fg-3">{{ item.hint }}</span>
            </span>
          </button>
        }
        <button
          type="button"
          class="menu-item items-start"
          role="menuitem"
          data-testid="export-options"
          (click)="openOptions()"
        >
          <span class="min-w-0">
            <span class="block text-fg">Options…</span>
            <span class="block text-xs text-fg-3">Size, panels and title</span>
          </span>
        </button>
        @if (videoNote(); as note) {
          <p class="px-3 pb-2 text-xs text-fg-3" data-testid="video-note">{{ note }}</p>
        }
        <div class="menu-separator"></div>
        <p class="menu-label">Data</p>
        @for (item of dataItems; track item.kind) {
          <button
            type="button"
            class="menu-item items-start"
            role="menuitem"
            [attr.data-testid]="'export-' + item.kind"
            (click)="start(item.kind)"
          >
            <span class="min-w-0">
              <span class="block text-fg">{{ item.label }}</span>
              <span class="block text-xs text-fg-3">{{ item.hint }}</span>
            </span>
          </button>
        }
        <div class="menu-separator"></div>
        <button
          type="button"
          class="menu-item"
          role="menuitem"
          data-testid="export-python"
          (click)="openPython()"
        >
          Open in Python…
        </button>
      </div>
    }

    @if (pythonOpen()) {
      <app-dialog
        heading="Open in Python"
        detail="Download the recording (zip) next to the script first."
        panelClass="max-w-2xl text-left"
        testId="python-snippet"
        (closed)="pythonOpen.set(false)"
      >
        <div class="dialog-body">
          <app-copy-field label="Python" [text]="snippet()" testId="python" block />
        </div>
        <div class="dialog-footer">
          <button
            type="button"
            class="btn btn-secondary"
            data-testid="python-download"
            (click)="start('zip')"
          >
            Download the recording
          </button>
        </div>
      </app-dialog>
    }

    @if (optionsOpen()) {
      <app-run-export-dialog
        [run]="run()"
        [formats]="videoKinds()"
        [initial]="optionsChoice()"
        [suggestedTitle]="videoTitle()"
        (closed)="optionsOpen.set(false)"
        (requested)="startVideo($event)"
      />
    }
  `,
})
export class RunExportMenuComponent {
  readonly run = input.required<Run>();
  /** Drawn at the top left of videos; by default the name of the simulation open on the page, when the run is its. */
  readonly title = input<string | null>(null);
  /** Which edge of the button the menu lines up with. */
  readonly align = input<'left' | 'right'>('left');

  private readonly exporter = inject(RunExporter);
  private readonly toast = inject(ToastService);
  private readonly document = inject(DOCUMENT);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly auth = inject(AuthService);
  private readonly simulations = inject(SimulationStore);

  readonly open = signal(false);
  readonly pythonOpen = signal(false);
  /** The options dialog, and where it starts. */
  readonly optionsOpen = signal(false);
  readonly optionsChoice = signal<ExportChoice>(DEFAULT_CHOICE);
  readonly job = signal<Job | null>(null);
  /** Where the open menu starts, relative to the button, so it stays on screen (null: by `align`). */
  readonly offset = signal<number | null>(null);
  /** The video formats this browser can make, once checked. */
  private readonly formats = signal<VideoFormat[] | null>(null);
  private abort: AbortController | null = null;

  readonly dataItems = DATA;

  /** The title videos get unless the dialog changes it: the input's, else the run's simulation's name. */
  readonly videoTitle = computed(() => {
    const title = this.title();
    if (title !== null) return title;
    const simulation = this.simulations.currentSimulation();
    const id = this.run().simulationId;
    return id && simulation?.id === id ? simulation.name : null;
  });

  constructor() {
    // Leaving the page (or closing the replay) stops an export that is still going.
    inject(DestroyRef).onDestroy(() => this.abort?.abort());
  }

  /** WebM until the check says otherwise, MP4 once it says the browser can, GIF always. */
  readonly videoKinds = computed<VideoFormat[]>(() => {
    const kinds: VideoFormat[] = this.formats() ?? ['webm', 'gif'];
    return (['webm', 'mp4', 'gif'] as VideoFormat[]).filter((k) => kinds.includes(k));
  });

  videoItems(): Item[] {
    return this.videoKinds().map((k) => VIDEO[k]);
  }

  /** Why WebM or MP4 aren't offered, when they aren't. */
  videoNote(): string | null {
    const formats = this.formats();
    if (!formats || formats.includes('webm')) return null;
    return "This browser can't encode video here (it needs WebCodecs on an https page); a GIF works everywhere.";
  }

  snippet(): string {
    return pythonSnippet(this.run());
  }

  label(kind: ExportKind): string {
    return LABELS[kind];
  }

  percent(job: Job): number {
    return Math.floor((100 * job.done) / Math.max(1, job.total));
  }

  readonly menuId = `export-menu-${++nextMenuId}`;
  readonly trigger = viewChild<ElementRef<HTMLButtonElement>>('trigger');

  toggle(): void {
    this.open.update((open) => !open);
    if (this.open()) this.place();
    if (this.open() && this.formats() === null) {
      void this.exporter.videoFormats().then((formats) => this.formats.set(formats));
    }
  }

  close(): void {
    this.open.set(false);
    this.pythonOpen.set(false);
    this.optionsOpen.set(false);
  }

  /** Opens the options dialog at this user's last choice there, for this browser's formats. */
  openOptions(): void {
    this.trigger()?.nativeElement.focus();
    this.open.set(false);
    this.optionsChoice.set(
      initialChoice(readChoice(this.storage(), this.choiceKey()), this.videoKinds())
    );
    this.optionsOpen.set(true);
  }

  openPython(): void {
    this.trigger()?.nativeElement.focus();
    this.open.set(false);
    this.pythonOpen.set(true);
  }

  /**
   * Lines the menu up with the button (its left edge, or its right one for `align: 'right'`), moved as
   * little as it takes to keep 16 px from the window's edges: the button may be anywhere on the page.
   */
  private place(): void {
    const view = this.document.documentElement.clientWidth;
    if (!view) {
      this.offset.set(null);
      return;
    }
    const rect = this.host.nativeElement.getBoundingClientRect();
    const w = Math.min(MENU_WIDTH, view - 32);
    const wanted = this.align() === 'right' ? rect.right - w : rect.left;
    const x = Math.max(16, Math.min(wanted, view - 16 - w));
    this.offset.set(Math.round(x - rect.left));
  }

  cancel(): void {
    this.abort?.abort();
  }

  /** Makes the video the options dialog asked for, and remembers the choice for next time. */
  startVideo(request: VideoExportRequest): Promise<void> {
    writeChoice(this.storage(), this.choiceKey(), request.choice);
    const { width, height, panels, title } = request;
    return this.start(request.format, { width, height, panels, title });
  }

  /**
   * Makes the export and saves it; progress shows meanwhile, and Cancel stops it. Videos are the quick default
   * unless `video` says otherwise.
   */
  async start(
    kind: ExportKind,
    video?: Pick<ExportOptions, 'width' | 'height' | 'panels' | 'title'>
  ): Promise<void> {
    if (this.job()) return;
    this.close();
    const run = this.run();
    const abort = new AbortController();
    this.abort = abort;
    this.job.set({ kind, done: 0, total: 0 });
    try {
      const blob = await this.exporter.export(run, kind, {
        title: this.videoTitle(),
        ...video,
        signal: abort.signal,
        onProgress: (done, total) => {
          if (this.abort === abort) this.job.set({ kind, done, total });
        },
      });
      if (!abort.signal.aborted) saveBlob(this.document, blob, exportFileName(run, kind));
    } catch (error) {
      if (!abort.signal.aborted) this.toast.error(exportError(kind, error));
    } finally {
      if (this.abort === abort) {
        this.abort = null;
        this.job.set(null);
      }
    }
  }

  private choiceKey(): string {
    return choiceKey(this.auth.userId());
  }

  private storage(): Storage | null {
    try {
      return this.document.defaultView?.localStorage ?? null;
    } catch {
      // Reading localStorage itself throws where storage is blocked.
      return null;
    }
  }
}

/** What went wrong, for people. */
export function exportError(kind: ExportKind, error: unknown): string {
  // The browser can't encode the format, or the run is longer or larger than the exporter allows: said as is.
  if (
    error instanceof Error &&
    (error.name === 'UnsupportedError' || error instanceof RangeError)
  ) {
    return error.message.charAt(0).toUpperCase() + error.message.slice(1);
  }
  const message = error instanceof Error ? error.message : errorMessage(error);
  return `The ${NOUNS[kind]} couldn't be made: ${message}`;
}
