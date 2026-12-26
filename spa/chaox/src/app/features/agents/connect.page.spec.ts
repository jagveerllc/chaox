import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { provideTestChaox } from '@/core/testing';
import { AssistantsPage } from './connect.page';

const ID = '23e45678-c4aa-4689-8abb-012345678901';

async function open(url: string) {
  TestBed.configureTestingModule({
    providers: [
      provideTestChaox(),
      provideRouter([{ path: 'connect', component: AssistantsPage }]),
    ],
  });
  const harness = await RouterTestingHarness.create(url);
  const element = harness.routeNativeElement!;
  return {
    harness,
    http: TestBed.inject(HttpTestingController),
    text: (testId: string) =>
      element.querySelector(`[data-testid="${testId}"]`)?.textContent?.trim() ?? null,
    value: (testId: string) =>
      element.querySelector<HTMLInputElement>(`[data-testid="${testId}-value"]`)?.value,
  };
}

describe('the assistants page', () => {
  it('has the steps for an account connection and the commands for this computer', async () => {
    const page = await open('/connect');
    page.http.verify();
    expect(page.value('connector')).toBe(`${location.origin}/mcp`);
    expect(page.value('local-claude')).toBe(
      "claude mcp add chaox -- uvx --from 'chaox[mcp]' chaox mcp"
    );
    expect(page.value('local-codex')).toMatch(/^codex mcp add chaox -- uvx /);
    expect(page.text('connect-simulation')).toBeNull();
  });

  it('gives a prompt for the simulation it was opened for', async () => {
    const page = await open(`/connect?simulation=${ID}`);
    page.http.expectOne(`/api/simulations/${ID}`).flush({ id: ID, name: 'Boids' });
    page.harness.detectChanges();
    expect(page.text('connect-simulation')).toContain('Boids');
    expect(page.text('prompt-text')).toContain(ID);
    // The prompt stays when the person picks another assistant.
    await page.harness.navigateByUrl('/connect?client=codex');
    expect(page.text('prompt-text')).toContain(ID);
    expect(page.value('connector')).toContain('codex mcp add chaox');
  });

  it('stays the general page for a simulation this person may not see, or no ID at all', async () => {
    const page = await open(`/connect?simulation=${ID}`);
    page.http
      .expectOne(`/api/simulations/${ID}`)
      .flush(null, { status: 404, statusText: 'Not Found' });
    page.harness.detectChanges();
    expect(page.text('connect-simulation')).toBeNull();

    TestBed.resetTestingModule();
    (await open('/connect?simulation=../me')).http.verify();
  });
});
