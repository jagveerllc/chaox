import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { COUNTER_SIMULATION, collectCspViolations } from './support/env';
import { test, expect } from './support/test';

/**
 * The embed page (`/embed/{id}`): nginx lets any site frame /embed/ and keeps every other page to the app's own
 * origin, and another site's page frames a public simulation and runs it with a link's values.
 */

test.describe('embed', () => {
  let embedder: Server | null = null;

  test.afterEach(() => {
    embedder?.close();
    embedder = null;
  });

  test('only /embed/ may be framed by other sites', async ({ request }) => {
    const policy = (headers: Record<string, string>) => headers['content-security-policy'] ?? '';
    const embed = await request.get('/embed/00000000-0000-0000-0000-000000000000?p.n=3');
    expect(embed.status()).toBe(200);
    expect(await embed.text()).toContain('<app-root');
    expect(policy(embed.headers())).toContain('frame-ancestors *;');
    expect(embed.headers()['x-frame-options']).toBeUndefined();
    expect(embed.headers()['x-content-type-options']).toBe('nosniff');

    for (const path of ['/', '/simulations', '/embed', '/w/x/simulations', '/index.html']) {
      const page = await request.get(path);
      expect(policy(page.headers()), path).toContain("frame-ancestors 'self';");
      expect(page.headers()['x-frame-options'], path).toBe('SAMEORIGIN');
    }
    // The rest of the policy is the app's, but for GitHub: only the app opens files from there.
    const app = await request.get('/');
    expect(policy(app.headers())).toContain(' https://raw.githubusercontent.com ');
    expect(policy(embed.headers()).replace('frame-ancestors *;', '')).toBe(
      policy(app.headers())
        .replace("frame-ancestors 'self';", '')
        .replace(' https://raw.githubusercontent.com', '')
    );
  });

  test("another site frames a public simulation and runs it with the link's values", async ({
    page,
    person,
    request,
    baseURL,
  }) => {
    const violations = collectCspViolations(page);
    const id = await person.createSimulation({
      name: 'e2e embed',
      sourceCode: COUNTER_SIMULATION,
      isPublic: true,
    });
    expect((await request.post(`/api/simulations/${id}/versions`)).ok()).toBeTruthy();

    // A page on another origin with the embed and, for contrast, the simulation's own page, which it may not frame.
    // It comes from a server of its own on the loopback address: a page Playwright fulfils counts as a public site,
    // which Chrome's local network access checks don't let frame localhost at all.
    const html =
      `<!doctype html><title>Embedder</title>` +
      `<iframe id="embed" src="${baseURL}/embed/${id}?p.n=7&seed=3" width="900" height="560"></iframe>` +
      `<iframe id="page" src="${baseURL}/simulations/${id}" width="900" height="560"></iframe>`;
    embedder = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end(html);
    });
    await new Promise<void>((resolve) => embedder!.listen(0, '127.0.0.1', resolve));
    await page.goto(`http://127.0.0.1:${(embedder.address() as AddressInfo).port}/`);
    const embed = page.frameLocator('#embed');
    await expect(embed.getByTestId('embed-title')).toContainText('e2e embed');
    await expect(embed.getByTestId('embed-open')).toHaveAttribute(
      'href',
      `${baseURL}/simulations/${id}?p.n=7&seed=3`
    );

    await embed.getByTestId('embed-run').click();
    await expect(embed.getByTestId('run-status')).toContainText(/Running|Paused|Completed/, {
      timeout: 150_000,
    });
    await expect(embed.getByTestId('run-status')).toContainText('Completed', { timeout: 60_000 });

    // The simulation's own page refused to load in the other site's frame.
    expect(violations.some((v) => v.includes(`frame-ancestors 'self'`))).toBe(true);
    await expect(page.frameLocator('#page').getByTestId('fork')).toHaveCount(0);
    expect(violations.filter((v) => !v.includes('frame-ancestors'))).toEqual([]);
  });
});
