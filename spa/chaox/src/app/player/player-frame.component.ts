import {
  AfterViewInit,
  Component,
  ElementRef,
  OnDestroy,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { DomSanitizer, type SafeResourceUrl } from '@angular/platform-browser';
import type { ParamJSON, ParamValues } from '@/api/types';
import { PageTheme } from '@/core/page-theme';
import { APP_CONFIG } from '@/core/settings';
import { addChange } from './changes';
import { type ExportedRecording, PlayerHost, type RecordingFetcher } from './player-host';
import type {
  LoadRequest,
  PlayerControl,
  PlayerInfo,
  PlayerMode,
  PlayerStatusUpdate,
  RuntimeVersions,
  RecordedPosition,
} from './protocol';

/**
 * One player page (`/player/`, or the server's `player.url` on an origin of its own, CONTRACTS.md C9) in a sandboxed
 * iframe, with its {@link PlayerHost}. The iframe is `sandbox="allow-scripts"` without `allow-same-origin`, so the page
 * and the simulations it runs never reach the app, its cookies or its tokens.
 *
 * Each time the page starts (and again if it reloads) the component sends `init` in its `mode`, then emits
 * `started`: the moment to `load` source or `replay` a recording. The page's height comes from its `resize`
 * messages, unless it fills its container; its status, info and runtime versions are signals.
 */
@Component({
  selector: 'app-player-frame',
  host: { class: 'block', '[class.h-full]': 'fill()' },
  template: `
    <iframe
      #frame
      [src]="src"
      sandbox="allow-scripts"
      [title]="label()"
      data-testid="player-frame"
      class="block w-full border-0 bg-canvas"
      [style.height]="fill() ? '100%' : frameHeight() + 'px'"
    ></iframe>
  `,
})
export class PlayerFrameComponent implements AfterViewInit, OnDestroy {
  /** `/player/`, or `https://<player origin>/player/` . */
  readonly url = inject(APP_CONFIG).settings.player.url;
  protected readonly src: SafeResourceUrl = inject(DomSanitizer).bypassSecurityTrustResourceUrl(
    this.url
  );
  readonly mode = input.required<PlayerMode>();
  readonly sceneOnly = input(false);
  readonly position = signal<RecordedPosition | null>(null);
  readonly seeked = output<RecordedPosition>();
  readonly label = input('Simulation player');
  /** The iframe is as high as this component's container, and the player fills it. */
  readonly fill = input(false);
  /** The iframe's height before (and whenever) the page reports less. */
  readonly minHeight = input(320);

  /** The page started (or restarted) and was sent `init`. */
  readonly started = output<void>();

  /** The page has said `ready` since it last loaded. */
  readonly pageReady = signal(false);
  readonly runtime = signal<RuntimeVersions | null>(null);
  readonly status = signal<PlayerStatusUpdate | null>(null);
  /** The current run's info; null until the page reports it after a load or replay. */
  readonly info = signal<PlayerInfo | null>(null);
  readonly height = signal(0);
  readonly frameHeight = computed(() => Math.max(this.minHeight(), this.height()));

  private readonly frame = viewChild.required<ElementRef<HTMLIFrameElement>>('frame');
  private readonly theme = inject(PageTheme);
  private host: PlayerHost | null = null;

  constructor() {
    effect(() => {
      const fill = this.fill();
      if (untracked(this.pageReady)) this.host?.layout(fill);
    });
    effect(() => {
      const theme = this.theme.current();
      if (untracked(this.pageReady)) this.host?.theme(theme);
    });
  }

  ngAfterViewInit(): void {
    const host = new PlayerHost(this.frame().nativeElement);
    this.host = host;
    host.on('ready', ({ runtime }) => {
      this.pageReady.set(true);
      this.runtime.set(runtime);
      this.info.set(null);
      this.status.set(null);
      this.position.set(null);
      host.init(this.mode(), this.theme.current(), this.sceneOnly());
      if (this.fill()) host.layout(true);
      this.started.emit();
    });
    host.on('runtime', (versions) => this.runtime.set(versions));
    host.on('escape', () => {
      this.frame().nativeElement.dispatchEvent(new CustomEvent('playerescape', { bubbles: true }));
    });
    host.on('status', (status) => this.status.set(status));
    host.on('info', (info) => this.info.set(info));
    host.on('changed', (change) =>
      this.info.update((info) => info && { ...info, changes: addChange(info.changes, change) })
    );
    host.on('seeked', (position) => {
      this.position.set(position);
      this.seeked.emit(position);
    });
    host.on('resize', (height) => this.height.set(height));
  }

  ngOnDestroy(): void {
    this.host?.destroy();
    this.host = null;
  }

  /** Live: runs `source` (C9 `load`). Clears the last run's info until the page reports the new one. */
  load(request: LoadRequest): void {
    if (!this.host) return;
    // What the page reported was about the previous run; the host drops what it still sends about it.
    this.info.set(null);
    this.status.set(null);
    this.host.load({ filename: 'sim.py', ...request });
  }

  control(action: PlayerControl, params?: ParamValues): void {
    this.host?.control(action, params);
  }

  speed(value: number): void {
    this.host?.speed(value);
  }

  /** Replay: hands the page a recording whose files `fetch` gets as the page asks for them. */
  replay(runJson: Record<string, unknown>, fetch: RecordingFetcher, params?: ParamJSON[]): void {
    if (!this.host) return;
    this.info.set(null);
    this.position.set(null);
    this.status.set(null);
    this.host.replay(runJson, fetch, params);
  }

  seekStep(step: number): void {
    this.position.set(null);
    this.host?.seekStep(step);
  }

  /** Live: the current run as C4 files (untrusted: check them before storing them). */
  exportRecording(): Promise<ExportedRecording> {
    return this.host
      ? this.host.exportRecording()
      : Promise.reject(new Error('The player is not open.'));
  }
}
