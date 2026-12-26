import { Component, computed, inject } from '@angular/core';
import { type ApiKeyPermission, ApiKeysPage } from '@jagveerllc/platform/accounts';
import { APP_CONFIG } from '@/core/settings';
import { WorkspaceService } from '@/core/workspace.service';

/** What an API key can do in Chaox, on the HTTP API and the server's MCP endpoint alike. */
@Component({
  selector: 'app-chaox-api-keys-page',
  imports: [ApiKeysPage],
  template: `
    <app-api-keys-page [permissions]="permissions()" example="/api/workspaces/{slug}/simulations" />
  `,
})
export class ChaoxApiKeysPage {
  private readonly config = inject(APP_CONFIG);
  private readonly workspaces = inject(WorkspaceService);
  private readonly mcp = this.config.customization.features['mcp'] !== false;

  protected readonly permissions = computed<ApiKeyPermission[]>(() => {
    const disabled = !this.workspaces.canEdit();
    return [
      {
        id: 'read',
        label: 'Read',
        description:
          'Read simulations, including source code and data files, run recordings and results.',
        required: true,
      },
      {
        id: 'run',
        label: 'Run',
        description:
          'Check code, start and cancel runs and sweeps. Server runs use workspace quota.',
        disabled: disabled || !this.config.settings.runs.onServer,
      },
      ...(this.mcp
        ? [
            {
              id: 'write',
              label: 'Write',
              description: 'Save simulations and add, replace or remove data files through MCP.',
              disabled,
            },
          ]
        : []),
    ];
  });
}
