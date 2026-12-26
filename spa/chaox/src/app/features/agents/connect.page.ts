import { Component, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { ConnectPage } from '@jagveerllc/platform/shell';
import { CopyField } from '@jagveerllc/platform/ui';
import { ApiService } from '@/core/services/api.service';
import { APP_CONFIG } from '@/core/settings';

const LOCAL_SERVER = "mcp add chaox -- uvx --from 'chaox[mcp]' chaox mcp";

/**
 * `/connect`: an assistant through the person's account, or one that runs simulations on this computer. Opened for a
 * simulation (`?simulation=<id>`), it gives a first prompt that finds it.
 */
@Component({
  selector: 'app-assistants-page',
  imports: [ConnectPage, CopyField, RouterLink],
  template: `
    <app-connect-page
      subtitle="Explore your simulations and compare run results from your own assistant."
      access="Simulation details, run summaries and metrics in the workspace you choose. Connect only an assistant that may have them."
      [permissions]="permissions"
      [example]="example()"
    >
      @if (simulation(); as sim) {
        <section
          class="card mt-6"
          aria-labelledby="for-simulation"
          data-testid="connect-simulation"
        >
          <h2 id="for-simulation" class="section-title">
            For <a [routerLink]="['/simulations', sim.id]" class="link">{{ sim.name }}</a>
          </h2>
          <p class="mt-1 mb-3 text-sm text-fg-2">
            Once your assistant is connected, ask it to open this simulation.
          </p>
          <app-copy-field label="Prompt" [text]="example()" testId="prompt" block />
        </section>
      }
      <section class="card mt-6 space-y-4" aria-labelledby="local" data-testid="local">
        <div>
          <h2 id="local" class="section-title">Run simulations on your computer</h2>
          <p class="mt-1 text-sm text-fg-2">
            The <code class="code">chaox</code> Python package has a server for assistants. Yours
            starts it, and it keeps runs in <code class="code">.chaox/runs/</code>. It needs no
            account, only
            <a
              href="https://docs.astral.sh/uv/"
              target="_blank"
              rel="noopener noreferrer"
              class="link"
              >uv</a
            >.
          </p>
        </div>
        @for (client of local; track client.name) {
          <app-copy-field [label]="client.name" [text]="client.command" [testId]="client.id" />
        }
        <p class="notice notice-warning text-xs">
          What an assistant runs this way runs with your permissions, outside any sandbox. Review
          it, or run it on the server.
        </p>
      </section>
    </app-connect-page>
  `,
})
export class AssistantsPage {
  private readonly appName = inject(APP_CONFIG).app.name;
  protected readonly permissions = `Reading source code, creating or editing private simulations and proposing runs are separate permissions. Each run or sweep needs your approval in ${this.appName} and counts toward the workspace's limits.`;
  /** Null until it is known to exist for this person. */
  protected readonly simulation = signal<{ id: string; name: string } | null>(null);
  protected readonly example = computed(() => {
    const sim = this.simulation();
    return sim
      ? `Open the ${this.appName} simulation "${sim.name}" (id ${sim.id}) and summarize its latest results.`
      : `Which simulations do I have in ${this.appName}? Summarize the results of the latest run.`;
  });
  protected readonly local = [
    { id: 'local-claude', name: 'Claude Code', command: `claude ${LOCAL_SERVER}` },
    { id: 'local-codex', name: 'Codex', command: `codex ${LOCAL_SERVER}` },
  ];

  constructor() {
    const api = inject(ApiService);
    const id = inject(ActivatedRoute).snapshot.queryParamMap.get('simulation');
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return;
    api.getSimulation(id).subscribe({
      next: ({ id, name }) => this.simulation.set({ id, name }),
      // Not found, or not theirs to see: the page is the general one.
      error: () => this.simulation.set(null),
    });
  }
}
