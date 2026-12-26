/** Test helpers for GitHub. Not imported by application code. */

import { vi } from 'vitest';

/**
 * Answers the browser's requests to GitHub's file host: a file's text by its address there, or an error's status; 404
 * for the rest. Null: GitHub can't be reached. Returns the requests as they come.
 */
export function stubGitHub(
  files: Record<string, string | number> | null
): { path: string; init?: RequestInit }[] {
  const requests: { path: string; init?: RequestInit }[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const path = url.replace('https://raw.githubusercontent.com/', '');
    requests.push({ path, init });
    if (!files) throw new TypeError('Failed to fetch');
    const answer = files[path] ?? 404;
    return typeof answer === 'number' ? new Response('', { status: answer }) : new Response(answer);
  });
  return requests;
}
