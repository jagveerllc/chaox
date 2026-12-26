import { inject } from '@angular/core';
import type { Routes } from '@angular/router';
import { authGuard, signedInMatch } from '@jagveerllc/platform/auth';
import { filesPage, settingsPages, workspaceSettingsPages } from '@jagveerllc/platform/settings';
import {
  WorkspaceHomePage,
  WorkspaceShell,
  notFoundRoute,
  signInRoutes,
  workspaceGuard,
  workspaceHomeGuard,
} from '@jagveerllc/platform/shell';
import { unsavedChangesGuard } from '@jagveerllc/platform/ui';
import { APP_CONFIG, agentRunsEnabled } from '@/core/settings';
import { MainLayout } from '@/layouts/main-layout';

export const routes: Routes = [
  ...signInRoutes('Write simulations in plain Python and run them in your browser or on a server.'),
  {
    // A public simulation for an <iframe> on another site: no app chrome, nothing that writes. nginx lets any site
    // frame /embed/ (CSP_EMBED_FRAME_ANCESTORS) and nothing else.
    path: 'embed/:id',
    data: { playerLink: true },
    title: 'Shared simulation',
    loadComponent: () => import('@/features/embed/embed.page').then((m) => m.EmbedPageComponent),
  },
  {
    path: '',
    component: MainLayout,
    children: [
      {
        path: '',
        pathMatch: 'full',
        canMatch: [signedInMatch],
        canActivate: [workspaceHomeGuard],
        title: 'Workspaces',
        component: WorkspaceHomePage,
      },
      // Visitors see what people make here before anything asks them to sign in.
      { path: '', pathMatch: 'full', redirectTo: 'simulations' },
      {
        path: 'w/:slug',
        canActivate: [workspaceGuard],
        title: 'Workspace',
        component: WorkspaceShell,
        children: [
          { path: '', pathMatch: 'full', redirectTo: 'simulations' },
          {
            path: 'simulations',
            data: { scope: 'workspace' },
            title: 'Simulations',
            loadComponent: () =>
              import('@/features/simulations/simulations.page').then(
                (m) => m.SimulationsPageComponent
              ),
          },
          {
            path: 'simulations/deleted',
            title: 'Deleted simulations',
            loadComponent: () =>
              import('@/features/simulations/deleted-simulations.page').then(
                (m) => m.DeletedSimulationsPageComponent
              ),
          },
          {
            path: 'simulations/:id',
            canDeactivate: [unsavedChangesGuard],
            data: { layout: 'full' },
            title: 'Simulation editor',
            loadComponent: () =>
              import('@/features/simulations/simulation-edit.page').then(
                (m) => m.SimulationEditPageComponent
              ),
          },
          {
            path: 'simulations/:id/classes/:classId',
            title: 'Class',
            loadComponent: () => import('@/features/classes/class.page').then((m) => m.ClassPage),
          },
          {
            // Code agents ran without saving it as a simulation (scratch runs).
            path: 'agent-runs',
            canMatch: [() => agentRunsEnabled(inject(APP_CONFIG))],
            title: 'Agent runs',
            loadComponent: () =>
              import('@/features/agents/agent-runs.page').then((m) => m.AgentRunsPageComponent),
          },
          workspaceSettingsPages([
            filesPage(
              'Both count the data files of simulations and the recordings of runs, also when visitors load them.'
            ),
          ]),
        ],
      },
      {
        // The public gallery: anyone can browse and run public simulations.
        path: 'simulations',
        title: 'Explore simulations',
        loadComponent: () =>
          import('@/features/simulations/simulations.page').then((m) => m.SimulationsPageComponent),
      },
      {
        path: 'simulations/:id',
        data: { layout: 'full', playerLink: true },
        title: 'Public simulation',
        loadComponent: () =>
          import('@/features/simulations/simulation-view.page').then(
            (m) => m.SimulationViewPageComponent
          ),
      },
      {
        // A person or Team, with what they made public here.
        path: 'u/:handle',
        title: 'Profile',
        loadComponent: () => import('@/features/makers/maker.page').then((m) => m.MakerPage),
      },
      {
        // What a secret link opens (/shared#<key>): one draft, run or sweep, without an account.
        path: 'shared',
        data: { layout: 'full' },
        loadChildren: () => import('@/features/links/shared.routes').then((m) => m.sharedRoutes),
      },
      {
        // Where a class takes its copies (/class#<key>).
        path: 'class',
        loadChildren: () =>
          import('@/features/classes/invitation.routes').then((m) => m.invitationRoutes),
      },
      {
        // A Python file on GitHub, at its address there: /github/<owner>/<repository>/blob/<branch>/<path>.py.
        path: 'github',
        title: 'From GitHub',
        data: { layout: 'full' },
        children: [
          {
            path: '**',
            loadComponent: () => import('@/features/github/github.page').then((m) => m.GitHubPage),
          },
        ],
      },
      {
        path: 'notifications',
        canActivate: [authGuard],
        title: 'Notifications',
        data: { subtitle: 'New comments on what you made, and after your own.' },
        loadComponent: () =>
          import('@jagveerllc/platform/notifications').then((m) => m.NotificationsPage),
      },
      settingsPages([
        {
          path: 'settings/notifications',
          canActivate: [authGuard],
          title: 'Notifications',
          loadComponent: () =>
            import('@jagveerllc/platform/notifications').then((m) => m.NotificationSettings),
        },
        {
          path: 'settings/comments',
          canActivate: [authGuard],
          title: 'Your comments',
          loadComponent: () =>
            import('@/features/comments/own-comments.page').then((m) => m.OwnCommentsPage),
        },
        {
          path: 'settings/api-keys',
          canActivate: [authGuard],
          title: 'API keys',
          loadComponent: () =>
            import('@/features/agents/api-keys.page').then((m) => m.ChaoxApiKeysPage),
        },
        {
          path: 'connect',
          canActivate: [authGuard],
          title: 'Connect an assistant',
          loadComponent: () =>
            import('@/features/agents/connect.page').then((m) => m.AssistantsPage),
        },
      ]),
      {
        path: 'connect/review/:id',
        canActivate: [authGuard],
        title: 'Review a run request',
        loadComponent: () =>
          import('@/features/agents/compute-review.page').then((m) => m.ComputeReviewPage),
      },
      notFoundRoute(),
    ],
  },
];
