import { Injectable, computed, inject } from '@angular/core';
import { type Workspace, Workspaces } from '@jagveerllc/platform/shell';
import { APP_CONFIG } from './settings';

/** The person's workspaces, and what Chaox asks about the current one: the installation has it and the plan too. */
@Injectable({ providedIn: 'root' })
export class WorkspaceService extends Workspaces {
  private readonly settings = inject(APP_CONFIG).settings;

  readonly aiAvailable = computed(
    () => this.settings.ai.models.length > 0 && this.hasFeature('ai')
  );
  /** Quick and batch runs. A check on the server needs only the installation's part. */
  readonly serverRunsAvailable = computed(
    () => this.settings.runs.onServer && this.hasFeature('cloud')
  );

  /**
   * Where someone's copy goes from a page outside any workspace: the current one when their role allows creating there,
   * else their personal one.
   */
  forCopies(): Workspace | null {
    this.selectHome();
    const current = this.current();
    if (current && this.canEdit()) return current;
    return this.workspaces().find((w) => w.kind === 'Personal') ?? null;
  }

  serverRunsUnavailableMessage(): string {
    return this.settings.runs.onServer
      ? "Server runs aren't included in this workspace's plan. You can still run simulations in your browser."
      : 'Server runs are not available on this server. You can still run simulations in your browser. An administrator can turn them on by configuring the cloud runner.';
  }
}
