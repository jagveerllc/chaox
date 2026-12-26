import { Component, input } from '@angular/core';
import { ProfileHeader } from '@jagveerllc/platform/profiles';
import { MakerSimulations } from './maker-simulations';

/** `/u/:handle`: the shared profile, which can be followed, blocked and reported, and what they made public here. */
@Component({
  selector: 'app-maker-page',
  imports: [MakerSimulations, ProfileHeader],
  template: `
    <div class="page">
      <app-profile-header #header [handle]="handle()" />
      @if (header.profile(); as profile) {
        <app-maker-simulations class="mt-10 block" [maker]="profile.id" />
      }
    </div>
  `,
})
export class MakerPage {
  readonly handle = input.required<string>();
}
