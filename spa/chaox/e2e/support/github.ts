import type { Page } from '@playwright/test';

/**
 * Answers the page's requests to GitHub's host for files of public repositories, by the file's address there; 404 for the
 * rest. The page's content security policy still applies. Returns the addresses that were asked for.
 */
export async function stubGitHub(page: Page, files: Record<string, string>): Promise<string[]> {
  const asked: string[] = [];
  await page.route('https://raw.githubusercontent.com/**', (route) => {
    const path = new URL(route.request().url()).pathname.slice(1);
    asked.push(path);
    return route.fulfill({
      status: path in files ? 200 : 404,
      contentType: 'text/plain; charset=utf-8',
      headers: { 'access-control-allow-origin': '*' },
      body: files[path] ?? '404: Not Found',
    });
  });
  return asked;
}
