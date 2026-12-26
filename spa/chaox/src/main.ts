import { RouteReuseStrategy } from '@angular/router';
import { provideProfiles } from '@jagveer/platform/profiles';
import { startApp } from '@jagveer/platform/start';
import { routes } from '@/app.routes';
import { EditorReuse } from '@/features/simulations/editor-reuse';
import type { Settings } from '@/core/settings';
import { WorkspaceService } from '@/core/workspace.service';

void startApp<Settings>(() => ({
  routes,
  pages: {
    workspace: true,
    destinations: ['simulations', 'agent-runs'],
    features: { 'agent-runs': 'execution', 'settings/api-keys': 'apiKeys', connect: 'connectors' },
  },
  workspaces: WorkspaceService,
  providers: [{ provide: RouteReuseStrategy, useClass: EditorReuse }, provideProfiles()],
}));
