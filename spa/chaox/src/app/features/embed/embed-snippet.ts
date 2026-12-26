/**
 * The HTML that embeds a public simulation on another site: an `<iframe>` of `/embed/{id}` (the page nginx lets any
 * site frame), with a link's values (`p.<name>=...&seed=`) when there are some.
 */

/** The embed page's path for a simulation. */
export function embedPath(simulationId: string): string {
  return `/embed/${encodeURIComponent(simulationId)}`;
}

/** Text for an HTML attribute value in double quotes. */
function attribute(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * The `<iframe>` snippet for `simulationId` on `origin` (the app's, as the browser sees it), titled after the
 * simulation, with `query` (without `?`; empty for none) on its URL.
 */
export function embedSnippet(
  origin: string,
  simulationId: string,
  name: string,
  query = ''
): string {
  const src = `${origin}${embedPath(simulationId)}${query ? `?${query}` : ''}`;
  return (
    `<iframe src="${attribute(src)}" title="${attribute(name)}" width="100%" height="560" ` +
    `style="border:0" loading="lazy" allow="fullscreen; clipboard-write"></iframe>`
  );
}
