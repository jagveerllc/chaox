import { TestBed } from '@angular/core/testing';
import { StubAuthProvider } from '@jagveerllc/platform/testing';
import { type TestOptions, provideTestChaox } from '@/core/testing';
import { MainLayout } from './main-layout';

function pages(options: TestOptions = {}) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ providers: [provideTestChaox(options)] });
  const fixture = TestBed.createComponent(MainLayout);
  fixture.detectChanges();
  const links = (fixture.nativeElement as HTMLElement).querySelectorAll('nav[aria-label="Main"] a');
  return Array.from(links).map((a) => [a.textContent?.trim(), a.getAttribute('href')]);
}

describe('MainLayout', () => {
  it("lists the workspace's pages and the gallery", () => {
    expect(pages()).toEqual([
      ['Simulations', '/w/acme/simulations'],
      ['Agent runs', '/w/acme/agent-runs'],
      ['Explore', '/simulations'],
      ['Notifications', '/notifications'],
    ]);
  });

  it('gives visitors the gallery', () => {
    expect(pages({ auth: new StubAuthProvider(), workspaces: null })).toEqual([
      ['Explore', '/simulations'],
    ]);
  });

  it('has Agent runs only where an agent can run code', () => {
    const labels = (options: TestOptions) => pages(options).map(([label]) => label);
    const without = ['Simulations', 'Explore', 'Notifications'];
    expect(labels({ settings: { runs: { onServer: false } } })).toEqual(without);
    expect(labels({ settings: { ai: { models: [] } }, features: { mcp: false } })).toEqual(without);
    expect(labels({ features: { mcp: false } })).toContain('Agent runs');
  });
});
