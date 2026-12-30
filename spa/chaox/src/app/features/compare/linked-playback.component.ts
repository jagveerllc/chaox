import {
  Component,
  computed,
  effect,
  input,
  model,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import { PlayerFrameComponent } from '@/player/player-frame.component';
import type { RecordedPosition } from '@/player/protocol';
import { moveInterval, stepAtTime, type ReplayTrack } from './replay-track';

@Component({
  selector: 'app-linked-scene',
  imports: [PlayerFrameComponent],
  host: { class: 'block min-w-0 overflow-hidden panel' },
  template: `
    <div class="flex items-center justify-between gap-1 border-b border-line px-3 py-2 text-xs">
      <strong class="flex min-w-0 items-center gap-2" [title]="track().label">
        <span class="size-2 shrink-0 rounded-full" [style.background-color]="track().color"></span>
        <span class="truncate">{{ track().label }}</span>
      </strong>
      @if (!frame.position() && frame.status()?.status === 'failed') {
        <span class="truncate text-danger-fg">Replay unavailable</span>
      } @else if (displayed(); as point) {
        @if (point.step !== null) {
          <span class="mono truncate text-fg-2">Step {{ point.step }} · t {{ point.t }}</span>
        } @else {
          <span class="truncate text-warning-fg">No frame available</span>
        }
      } @else {
        <span class="truncate text-fg-3">Loading frame…</span>
      }
    </div>
    <app-player-frame
      #frame
      mode="replay"
      [label]="track().label"
      [sceneOnly]="true"
      [minHeight]="160"
      (started)="start()"
      (seeked)="displayed.set($event)"
    />
  `,
})
export class LinkedSceneComponent {
  readonly track = input.required<ReplayTrack>();
  readonly time = input.required<number>();
  private readonly frame = viewChild.required(PlayerFrameComponent);
  private readonly starts = signal(0);
  // The old frame stays on screen during a seek. Keep its label too, while the
  // clock still waits for the player to acknowledge the new position.
  protected readonly displayed = signal<RecordedPosition | null>(null);
  readonly ready = computed(() => this.frame().position()?.step != null);
  readonly failed = computed(
    () =>
      this.frame().position()?.step === null ||
      (!this.ready() && this.frame().status()?.status === 'failed')
  );
  private readonly step = computed(() => stepAtTime(this.time(), this.track()));
  constructor() {
    effect(() => {
      if (!this.starts()) return;
      const track = this.track();
      const frame = this.frame();
      this.displayed.set(null);
      untracked(() => frame.replay(track.manifest, track.fetch));
    });
    effect(() => {
      if (!this.starts()) return;
      const step = this.step();
      const frame = this.frame();
      untracked(() => frame.seekStep(step));
    });
  }
  start() {
    this.starts.update((n) => n + 1);
  }
}

/** Only move the clock once every visible sandbox has confirmed its sampled position.
 * Seek IDs in PlayerHost discard stale replies, even when the thumb is dragged quickly. */
@Component({
  selector: 'app-linked-playback',
  imports: [LinkedSceneComponent],
  host: { class: 'block min-w-0 max-md:flex max-md:flex-col' },
  template: `
    <div
      class="grid min-w-0 gap-3"
      [class.md:grid-cols-2]="tracks().length > 1"
      [class.xl:grid-cols-3]="tracks().length > 2"
    >
      @for (track of tracks(); track track) {
        <app-linked-scene [track]="track" [time]="time()" />
      }
    </div>
    <div class="mt-3 flex items-center gap-2 max-md:order-first max-md:mt-0 max-md:mb-3">
      <button type="button" class="btn btn-primary btn-sm" [disabled]="failed()" (click)="toggle()">
        {{ playing() ? 'Pause' : 'Play' }}
      </button>
      <button
        type="button"
        class="btn btn-icon btn-secondary btn-sm"
        aria-label="Previous interval"
        [disabled]="time() <= 0"
        (click)="nudge(-1)"
      >
        −
      </button>
      <input
        #slider
        type="range"
        aria-label="Simulation time"
        class="min-w-0 flex-1 accent-accent"
        [min]="0"
        [max]="end()"
        [step]="rangeStep()"
        [value]="time()"
        (input)="seek(slider.valueAsNumber)"
      />
      <button
        type="button"
        class="btn btn-icon btn-secondary btn-sm"
        aria-label="Next interval"
        [disabled]="time() >= end()"
        (click)="nudge(1)"
      >
        +
      </button>
      <span class="mono text-xs text-fg-2">t {{ formatted() }}</span>
    </div>
    @if (failed()) {
      <p role="alert" class="notice notice-danger mt-2 text-xs">
        A recorded frame could not be shown. Playback is paused.
      </p>
    } @else if (sampled()) {
      <p class="hint mt-2">
        Each scene shows the last recorded frame at or before the selected time.
      </p>
    }
  `,
})
export class LinkedPlaybackComponent {
  readonly tracks = input.required<readonly ReplayTrack[]>();
  readonly time = model(0);
  readonly playing = signal(false);
  readonly scenes = viewChildren(LinkedSceneComponent);
  readonly failed = computed(() => this.scenes().some((s) => s.failed()));
  readonly end = computed(() => Math.min(...this.tracks().map((t) => t.end)));
  readonly interval = computed(() => Math.min(...this.tracks().map((t) => t.dt * t.stride)));
  readonly sampled = computed(() =>
    this.tracks().some((t) => t.stride > 1 || t.dt !== this.interval())
  );
  readonly rangeStep = computed(() =>
    this.tracks().every((t) => t.dt === this.tracks()[0].dt)
      ? this.tracks()[0].dt
      : Math.min(...this.tracks().map((t) => t.dt), this.end() / 1000)
  );
  readonly formatted = computed(() => String(Number(this.time().toPrecision(7))));

  constructor() {
    effect((cleanup) => {
      if (!this.playing()) return;
      const now = this.time();
      if (this.failed() || now >= this.end()) {
        this.playing.set(false);
        return;
      }
      const scenes = this.scenes();
      if (scenes.length !== this.tracks().length || !scenes.every((s) => s.ready())) return;
      const next = Math.min(this.end(), moveInterval(now, this.interval(), 1));
      const timer = setTimeout(() => this.time.set(next), 60);
      cleanup(() => clearTimeout(timer));
    });
  }
  toggle() {
    if (!this.playing() && this.time() >= this.end()) this.time.set(0);
    this.playing.update((p) => !p);
  }
  nudge(direction: 1 | -1) {
    this.seek(moveInterval(this.time(), this.interval(), direction));
  }
  seek(t: number) {
    this.playing.set(false);
    if (Number.isFinite(t)) this.time.set(Math.max(0, Math.min(this.end(), t)));
  }
}
