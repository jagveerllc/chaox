import { Lexer, type Token, type Tokens } from 'marked';

/** A secret link to a run or a sweep that a guide shows in place. */
export interface LiveLink {
  label: string;
  /** What opens it: the part of its address after `#`. */
  key: string;
  /** The metric its chart starts with. */
  metric: string | null;
}

/** What a readme is made of: Markdown, and between it the runs and sweeps of the links that have a line of their own. */
export type GuidePart = { text: string } | { live: LiveLink[] };

/**
 * Splits a readme. The links of one paragraph belong together: their runs play side by side. Every other link stays
 * a link.
 */
export function guideParts(readme: string, origin: string): GuidePart[] {
  let tokens: Token[];
  try {
    tokens = new Lexer({ gfm: true }).lex(readme);
  } catch {
    return [{ text: readme }];
  }
  // The targets of links are often listed at the end. Every piece of text needs them.
  const targets = tokens.flatMap((token) => (token.type === 'def' ? [token.raw] : [])).join('\n');
  const parts: GuidePart[] = [];
  let text = '';
  const endText = () => {
    if (text.trim()) parts.push({ text: targets ? `${text}\n\n${targets}` : text });
    text = '';
  };
  for (const token of tokens) {
    const live = token.type === 'paragraph' ? liveLinks(token as Tokens.Paragraph, origin) : [];
    if (live.length > 0) {
      endText();
      parts.push({ live });
    } else if (token.type !== 'def') text += token.raw;
  }
  endText();
  return parts;
}

/** Whether the readme shows a run or a sweep, so that it is a guide. */
export function isGuide(readme: string, origin: string): boolean {
  return guideParts(readme, origin).some((part) => 'live' in part);
}

/** The links of a paragraph that has nothing else, each on its own line; none when it has anything else. */
function liveLinks(paragraph: Tokens.Paragraph, origin: string): LiveLink[] {
  const links: LiveLink[] = [];
  let onLine = 0;
  for (const token of paragraph.tokens) {
    if (token.type === 'br') onLine = 0;
    else if (token.type === 'text' && !token.raw.trim())
      onLine = token.raw.includes('\n') ? 0 : onLine;
    else {
      const link = token.type === 'link' ? liveLink(token as Tokens.Link, origin) : null;
      if (!link || onLine++ > 0) return [];
      links.push(link);
    }
  }
  return links;
}

function liveLink(link: Tokens.Link, origin: string): LiveLink | null {
  if (!URL.canParse(link.href)) return null;
  const url = new URL(link.href);
  if (url.origin !== origin || url.pathname !== '/shared' || url.hash.length < 2) return null;
  const label = plainText(link.tokens);
  return {
    label: label === link.href ? '' : label,
    key: url.hash.slice(1),
    metric: url.searchParams.get('metric'),
  };
}

function plainText(tokens: readonly Token[]): string {
  return (tokens as readonly Tokens.Generic[])
    .map((token) => (token.tokens ? plainText(token.tokens) : token['text']))
    .join('');
}

/** A link for the readme. What the label has of Markdown's own signs shows as typed. */
export function liveMarkdown(address: string, label: string, metric: string | null): string {
  const url = new URL(address);
  if (metric) url.searchParams.set('metric', metric);
  return `[${label.replace(/[\\[\]*_`<>]/g, '\\$&').replace(/\s+/g, ' ')}](${url.href})`;
}
