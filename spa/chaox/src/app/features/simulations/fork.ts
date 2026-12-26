import { Injectable, inject } from '@angular/core';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { AuthService } from '@jagveerllc/platform/auth';
import { ApiService } from '@/core/services/api.service';
import { ToastService } from '@jagveerllc/platform/ui';
import { WorkspaceService } from '@/core/workspace.service';
import { reportRequestError } from './runs';

/** What forking needs to know about a simulation. */
export interface Forkable {
  id: string;
  isPublic: boolean;
  /** Its workspace, when the caller is a member (a private simulation is forked into it). */
  workspaceSlug?: string | null;
  version?: number;
}

/**
 * Forks simulations, from their page or a gallery card. A public simulation can be forked by anyone signed in: into the
 * current workspace when their role there allows creating, else their personal one. A private one only by its
 * workspace's Members, Admins and Owners, and only into that workspace, so private content can't leave it. Signed out,
 * forking signs in first and comes back to the simulation's page, which then forks (`?fork=1`).
 */
@Injectable({ providedIn: 'root' })
export class ForkService {
  private readonly api = inject(ApiService);
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly workspaces = inject(WorkspaceService);

  /** Forks it and opens the copy in the editor; resolves when done (or explained to the person). */
  async fork(simulation: Forkable): Promise<void> {
    if (!this.auth.isAuthenticated()) {
      const version = simulation.version === undefined ? '' : `&version=${simulation.version}`;
      await this.auth.login(`/simulations/${simulation.id}?fork=1${version}`);
      return;
    }
    try {
      await this.workspaces.ensureLoaded();
      const target = this.target(simulation);
      if (!target) {
        throw new Error('No workspace to fork into');
      }
      const result = await firstValueFrom(
        this.api.forkSimulation(simulation.id, target.slug, simulation.version)
      );
      this.toast.success(`Forked into ${target.name}. Opening your copy…`);
      void this.router.navigate(['/w', target.slug, 'simulations', result.id]);
    } catch (error) {
      reportRequestError(
        error,
        this.toast,
        this.workspaces,
        "The simulation couldn't be forked. Try again."
      );
    }
  }

  /** A private one is only copied within its own workspace. */
  private target(simulation: Forkable) {
    if (simulation.isPublic) return this.workspaces.forCopies();
    return this.workspaces.workspaces().find((w) => w.slug === simulation.workspaceSlug) ?? null;
  }
}
