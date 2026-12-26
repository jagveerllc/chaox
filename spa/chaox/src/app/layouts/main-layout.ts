import { Component, computed, inject } from '@angular/core';
import { AuthService } from '@jagveerllc/platform/auth';
import { Notifications } from '@jagveerllc/platform/notifications';
import { AppShell, type NavItem } from '@jagveerllc/platform/shell';
import { APP_CONFIG, agentRunsEnabled } from '@/core/settings';
import { WorkspaceService } from '@/core/workspace.service';

/** The pages in the app bar: the workspace's own, and the gallery that everyone sees. */
@Component({
  selector: 'app-main-layout',
  imports: [AppShell],
  template: `<app-shell [nav]="nav()" />`,
})
export class MainLayout {
  private readonly workspaces = inject(WorkspaceService);
  private readonly auth = inject(AuthService);
  private readonly notifications = inject(Notifications);
  private readonly agentRuns = agentRunsEnabled(inject(APP_CONFIG));

  protected readonly nav = computed<NavItem[]>(() => {
    const slug = this.workspaces.current()?.slug;
    return [
      ...(slug ? [{ label: 'Simulations', link: ['/w', slug, 'simulations'] }] : []),
      ...(slug && this.agentRuns
        ? [{ label: 'Agent runs', link: ['/w', slug, 'agent-runs'] }]
        : []),
      { label: 'Explore', link: '/simulations', key: 'explore', testId: 'explore' },
      ...(this.auth.isAuthenticated()
        ? [{ label: 'Notifications', link: '/notifications', badge: this.notifications.count() }]
        : []),
    ];
  });

  constructor() {
    this.notifications.watch();
  }
}
