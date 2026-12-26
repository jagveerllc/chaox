import {
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import type { ExportPanel, VideoFormat } from '@chaox/player';
import { Dialog } from '@jagveerllc/platform/ui';
import { errorMessage } from '@jagveerllc/platform/http';
import type { Run } from '@/api/types';
import {
  MAX_TITLE,
  SIZE_LABELS,
  SIZE_PRESETS,
  presetSize,
  type ExportChoice,
  type SizePreset,
} from './export-options';
import { RunExporter } from './run-export';

/** What the dialog asks the Export menu to make. */
export interface VideoExportRequest {
  format: VideoFormat;
  width: number;
  height: number;
  /** The panels' ids, or null for every panel. */
  panels: string[] | null;
  /** Drawn at the top left; null for none. */
  title: string | null;
  /** To remember for next time. */
  choice: ExportChoice;
}

const FORMAT_LABELS: Record<VideoFormat, string> = { webm: 'WebM', mp4: 'MP4', gif: 'GIF' };

const KIND_LABELS: Record<string, string> = {
  points: 'Points',
  network: 'Network',
  grid: 'Grid',
  chart: 'Chart',
  value: 'Value',
};

/**
 * The Export menu's options for a video or GIF of a run (C17): the format, a size (presets within the player's caps),
 * which panels to show (the run's own, from its run.json) and a title, the simulation's name unless changed. It starts
 * from the last choice (`initial`) and emits what to make; the menu makes it.
 */
@Component({
  selector: 'app-run-export-dialog',
  imports: [Dialog],
  template: `
    <app-dialog
      heading="Export a video"
      detail="The run's replay, drawn frame by frame: one recorded frame per video frame."
      testId="export-options-dialog"
      (closed)="closed.emit()"
    >
      <form class="contents" (submit)="$event.preventDefault(); submit()" novalidate>
        <div class="dialog-body space-y-5">
          <fieldset>
            <legend class="label">Format</legend>
            <div class="segmented" role="group" aria-label="Format">
              @for (f of formats(); track f) {
                <button
                  type="button"
                  class="segment"
                  [class.segment-active]="format() === f"
                  [attr.aria-pressed]="format() === f"
                  [attr.data-testid]="'export-format-' + f"
                  (click)="format.set(f)"
                >
                  {{ formatLabel(f) }}
                </button>
              }
            </div>
          </fieldset>

          <fieldset>
            <legend class="label">Size</legend>
            <div class="segmented flex-wrap" role="group" aria-label="Size">
              @for (preset of presets; track preset) {
                <button
                  type="button"
                  class="segment"
                  [class.segment-active]="size() === preset"
                  [attr.aria-pressed]="size() === preset"
                  [attr.data-testid]="'export-size-' + preset"
                  (click)="size.set(preset)"
                >
                  {{ sizeLabel(preset) }}
                  <span class="mono text-xs text-fg-4">{{ pixels(preset) }}</span>
                </button>
              }
            </div>
            @if (format() === 'gif') {
              <p class="hint">GIFs hold at most 600 frames; longer runs are sampled evenly.</p>
            } @else {
              <p class="hint">
                Up to 2 minutes at 30 frames a second; longer runs are sampled evenly.
              </p>
            }
          </fieldset>

          <fieldset>
            <legend class="label">Panels</legend>
            @if (panels(); as list) {
              @if (list.length > 0) {
                <ul
                  class="max-h-52 divide-y divide-line overflow-y-auto rounded-lg border border-line"
                  data-testid="export-panels"
                >
                  @for (panel of list; track panel.id) {
                    <li>
                      <label
                        class="flex cursor-pointer items-center gap-2.5 px-3 py-2 text-sm hover:bg-white/5"
                      >
                        <input
                          type="checkbox"
                          class="checkbox"
                          [checked]="!excluded().has(panel.id)"
                          [attr.data-panel]="panel.id"
                          (change)="toggle(panel.id)"
                        />
                        <span class="min-w-0 truncate text-fg">{{ panel.title }}</span>
                        <span class="ml-auto shrink-0 text-xs text-fg-3">{{ kind(panel) }}</span>
                      </label>
                    </li>
                  }
                </ul>
                @if (nothingSelected()) {
                  <p class="field-error" role="alert">Pick at least one panel.</p>
                } @else if (excluded().size > 0) {
                  <button type="button" class="link mt-1.5 text-xs" (click)="excluded.set(empty)">
                    Show them all
                  </button>
                }
              } @else {
                <p class="hint">The run lists no panels; the video shows what it recorded.</p>
              }
            } @else if (panelsError(); as message) {
              <p class="hint" data-testid="export-panels-error">
                {{ message }} The video shows every panel.
              </p>
            } @else {
              <p class="flex items-center gap-2 text-sm text-fg-3" role="status">
                <span class="spinner spinner-sm text-accent-fg"></span>
                Reading the run's panels…
              </p>
            }
          </fieldset>

          <fieldset>
            <legend class="sr-only">Title</legend>
            <label
              class="flex w-fit cursor-pointer items-center gap-2 text-[13px] font-medium text-fg-2"
            >
              <input
                type="checkbox"
                class="checkbox"
                [checked]="titleOn()"
                data-testid="export-title-on"
                (change)="titleOn.set(!titleOn())"
              />
              Title
            </label>
            <input
              type="text"
              class="input mt-2"
              aria-label="Title"
              placeholder="Drawn at the top left"
              [attr.maxlength]="maxTitle"
              [disabled]="!titleOn()"
              [value]="titleText()"
              data-testid="export-title"
              (input)="titleText.set($any($event.target).value)"
            />
          </fieldset>
        </div>

        <div class="dialog-footer">
          <button type="button" class="btn btn-ghost" (click)="closed.emit()">Cancel</button>
          <button
            type="submit"
            class="btn btn-primary"
            autofocus
            [disabled]="nothingSelected()"
            data-testid="export-options-submit"
          >
            Export {{ formatLabel(format()) }}
          </button>
        </div>
      </form>
    </app-dialog>
  `,
})
export class RunExportDialogComponent implements OnInit {
  readonly run = input.required<Run>();
  /** The formats this browser can make (GIF at least). */
  readonly formats = input.required<VideoFormat[]>();
  /** Where the dialog starts: the last choice, or the defaults. */
  readonly initial = input.required<ExportChoice>();
  /** The title it suggests, e.g. the simulation's name. */
  readonly suggestedTitle = input<string | null>(null);

  readonly closed = output<void>();
  readonly requested = output<VideoExportRequest>();

  private readonly exporter = inject(RunExporter);
  private readonly abort = new AbortController();

  readonly presets = SIZE_PRESETS;
  readonly maxTitle = MAX_TITLE;
  readonly empty: ReadonlySet<string> = new Set();

  readonly format = signal<VideoFormat>('webm');
  readonly size = signal<SizePreset>('medium');
  readonly titleOn = signal(true);
  readonly titleText = signal('');
  /** The run's panels, once read (null until then, or when they couldn't be). */
  readonly panels = signal<ExportPanel[] | null>(null);
  readonly panelsError = signal<string | null>(null);
  /** The panels left out, by id. */
  readonly excluded = signal<ReadonlySet<string>>(this.empty);

  readonly nothingSelected = computed(() => {
    const panels = this.panels();
    return !!panels && panels.length > 0 && panels.every((p) => this.excluded().has(p.id));
  });

  constructor() {
    inject(DestroyRef).onDestroy(() => this.abort.abort());
  }

  ngOnInit(): void {
    const initial = this.initial();
    this.format.set(this.formats().includes(initial.format) ? initial.format : this.formats()[0]!);
    this.size.set(initial.size);
    this.titleOn.set(initial.title);
    this.titleText.set((this.suggestedTitle() ?? '').slice(0, MAX_TITLE));
    this.exporter.panels(this.run(), this.abort.signal).then(
      (panels) => this.panels.set(panels),
      (error: unknown) => {
        if (this.abort.signal.aborted) return;
        const message = error instanceof Error ? error.message : errorMessage(error);
        this.panelsError.set(`The run's panels couldn't be read (${message}).`);
      }
    );
  }

  formatLabel(format: VideoFormat): string {
    return FORMAT_LABELS[format];
  }

  sizeLabel(preset: SizePreset): string {
    return SIZE_LABELS[preset];
  }

  pixels(preset: SizePreset): string {
    const { width, height } = presetSize(this.format(), preset);
    return `${width} × ${height}`;
  }

  kind(panel: ExportPanel): string {
    return KIND_LABELS[panel.channel ?? panel.kind] ?? panel.kind;
  }

  toggle(id: string): void {
    this.excluded.update((excluded) => {
      const next = new Set(excluded);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  submit(): void {
    if (this.nothingSelected()) return;
    const format = this.format();
    const { width, height } = presetSize(format, this.size());
    const panels = this.panels();
    const excluded = this.excluded();
    const title = this.titleOn() ? this.titleText().trim() : '';
    this.requested.emit({
      format,
      width,
      height,
      panels:
        panels && excluded.size > 0
          ? panels.filter((p) => !excluded.has(p.id)).map((p) => p.id)
          : null,
      title: title || null,
      choice: { format, size: this.size(), title: this.titleOn() },
    });
  }
}
