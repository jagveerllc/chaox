import { Component, DOCUMENT, computed, inject, input } from '@angular/core';
import { Markdown } from '@jagveerllc/platform/markdown';
import { GuideLiveComponent } from './guide-live.component';
import { guideParts } from './guide-parts';

/**
 * A simulation's readme. A link to a run or a sweep that has a line of its own shows as the run or the sweep, once
 * the reader gets there.
 */
@Component({
  selector: 'app-guide',
  imports: [GuideLiveComponent, Markdown],
  host: { class: 'block space-y-5' },
  template: `
    @for (part of parts(); track part) {
      @if ('live' in part) {
        @defer (on viewport) {
          <app-guide-live [links]="part.live" />
        } @placeholder {
          <div class="panel h-80"></div>
        }
      } @else {
        <app-markdown [text]="part.text" [headingLevel]="headingLevel()" />
      }
    }
  `,
})
export class GuideComponent {
  readonly text = input.required<string>();
  /** The level of a `#` heading: one below the heading that the text stands under. */
  readonly headingLevel = input.required<number>();

  private readonly origin = inject(DOCUMENT).location.origin;
  protected readonly parts = computed(() => guideParts(this.text(), this.origin));
}
