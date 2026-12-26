import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import type { Workspace } from '@jagveerllc/platform/shell';
import { provideTestChaox, testWorkspace } from '@/core/testing';
import { ChaoxApiKeysPage } from './api-keys.page';

/** The page with its dialog for a new key open. */
async function render(workspace: Workspace, features: Record<string, boolean> = {}) {
  TestBed.configureTestingModule({
    imports: [ChaoxApiKeysPage],
    providers: [provideTestChaox({ features, workspaces: [workspace] })],
  });
  const fixture = TestBed.createComponent(ChaoxApiKeysPage);
  const element = fixture.nativeElement as HTMLElement;
  const q = (id: string) => element.querySelector<HTMLInputElement>(`[data-testid="${id}"]`);
  fixture.detectChanges();
  TestBed.inject(HttpTestingController)
    .expectOne({ method: 'GET', url: `/api/workspaces/${workspace.slug}/api-keys` })
    .flush({ items: [] });
  await fixture.whenStable();
  fixture.detectChanges();
  q('new-api-key')!.click();
  await fixture.whenStable();
  fixture.detectChanges();
  return q;
}

describe('Chaox API keys', () => {
  afterEach(() => TestBed.inject(HttpTestingController).verify());

  it('offers a key that only reads, and more to whoever can edit', async () => {
    const q = await render(testWorkspace());
    expect(q('api-key-permission-read')!.checked).toBe(true);
    expect(q('api-key-permission-read')!.disabled).toBe(true);
    for (const more of ['run', 'write']) {
      expect(q(`api-key-permission-${more}`)!.checked).toBe(false);
      expect(q(`api-key-permission-${more}`)!.disabled).toBe(false);
    }
  });

  it('gives a Viewer keys that read, and nobody one that writes without MCP', async () => {
    const q = await render(testWorkspace({ role: 'Viewer' }), { mcp: false });
    expect(q('api-key-permission-run')!.disabled).toBe(true);
    expect(q('api-key-permission-write')).toBeNull();
  });
});
