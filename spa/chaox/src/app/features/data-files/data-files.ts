/**
 * Data files (CONTRACTS.md C16) on the web app's side: the name rule, checking an upload against the limits before it
 * is sent, and previews of a file's head (a CSV/TSV as a table, JSON or text as lines). Everything here is pure.
 *
 * A file's bytes are untrusted (anyone who can edit the simulation, or an agent, put them there): previews are text
 * for Angular to interpolate, never HTML.
 */
import { formatNumber } from '@jagveerllc/platform/i18n';
import type { DataFile, DataLimits } from '@/api/types';
import { formatBytes as recordingBytes } from '@/player/recording';

/** C16: letters, digits, `.`, `_` and `-`, starting with a letter or digit, at most 100 characters, not ending in `.`. */
const DATA_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function isDataFileName(name: unknown): boolean {
  return typeof name === 'string' && DATA_FILE_NAME.test(name) && !name.endsWith('.');
}

/** What is wrong with a name, for people; null when it follows the rule. */
export function dataFileNameProblem(name: string): string | null {
  if (isDataFileName(name)) return null;
  if (name.length === 0) return 'A data file needs a name.';
  if (name.length > 100) return 'Names are at most 100 characters long.';
  if (!/^[A-Za-z0-9]/.test(name)) return 'Names start with a letter or a digit.';
  if (name.endsWith('.')) return "Names can't end with a dot.";
  return 'Names may use only letters, digits, dots, hyphens and underscores (no spaces or folders).';
}

/**
 * A name close to `name` that follows the rule, to suggest when it doesn't: spaces and other characters become `_`,
 * leading dots and underscores go, and it is cut to 100 characters. Null when nothing usable is left.
 */
export function suggestDataFileName(name: string): string | null {
  let suggestion = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+/, '');
  suggestion = suggestion.slice(0, 100).replace(/\.+$/, '');
  return isDataFileName(suggestion) ? suggestion : null;
}

/** The line of code that reads a file, for "Copy". */
export function dataSnippet(name: string): string {
  return `cx.data("${name}")`;
}

/** A file someone chose to upload, and the name it gets. */
export interface UploadCandidate {
  name: string;
  size: number;
}

export type UploadCheck =
  | { name: string; size: number; ok: true; replaces: DataFile | null }
  | { name: string; size: number; ok: false; problem: string };

/**
 * Checks files chosen together against the name rule and the limits, in order, as if those before were uploaded:
 * the size of each, the number of files and the total (a replaced file's old size no longer counts). Two files with
 * the same name in one batch are refused (the second would replace the first).
 */
export function checkUploads(
  existing: readonly DataFile[],
  candidates: readonly UploadCandidate[],
  limits: DataLimits
): UploadCheck[] {
  const sizes = new Map(existing.map((file) => [file.name, file.size]));
  let total = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  const seen = new Set<string>();
  return candidates.map(({ name, size }) => {
    const refuse = (problem: string): UploadCheck => ({ name, size, ok: false, problem });
    const nameProblem = dataFileNameProblem(name);
    if (nameProblem) {
      const suggestion = suggestDataFileName(name);
      return refuse(
        suggestion && suggestion !== name
          ? `${nameProblem} Rename it, for example to "${suggestion}", and upload it again.`
          : nameProblem
      );
    }
    if (seen.has(name)) return refuse('Another file you chose has the same name.');
    if (size > limits.maxFileBytes) {
      const [it, most] = compareBytes(size, limits.maxFileBytes);
      return refuse(`It is ${it}; a data file may be at most ${most}.`);
    }
    const previous = sizes.get(name);
    if (previous === undefined && sizes.size >= limits.maxFiles)
      return refuse(`A simulation version may have at most ${limits.maxFiles} data files.`);
    const after = total - (previous ?? 0) + size;
    if (after > limits.maxTotalBytes) {
      const [all, most] = compareBytes(after, limits.maxTotalBytes);
      return refuse(
        `The files would hold ${all} in all; a simulation version may hold at most ${most}.`
      );
    }
    seen.add(name);
    sizes.set(name, size);
    total = after;
    const replaces = existing.find((file) => file.name === name) ?? null;
    return { name, size, ok: true, replaces };
  });
}

/** A data file a run used, as its recording's run.json lists it (C4 `data.files`). */
export interface RunDataFile {
  name: string;
  size: number;
  sha256: string;
}

/**
 * The data files a run used, from its run.json (`data.files`; left out when there were none). The manifest comes from
 * the run (user code wrote it), so only well-formed entries are kept, at most 100.
 */
export function runDataFiles(runJson: Record<string, unknown>): RunDataFile[] {
  const data = runJson['data'];
  const files =
    typeof data === 'object' && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>)['files']
      : null;
  if (!Array.isArray(files)) return [];
  const result: RunDataFile[] = [];
  for (const entry of files.slice(0, 100)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { name, size, sha256 } = entry as Record<string, unknown>;
    if (
      isDataFileName(name) &&
      Number.isSafeInteger(size) &&
      (size as number) >= 0 &&
      typeof sha256 === 'string' &&
      /^[0-9a-f]{64}$/.test(sha256)
    ) {
      result.push({ name: name as string, size: size as number, sha256 });
    }
  }
  return result;
}

/** The files' sizes added up. */
export function totalBytes(files: readonly Pick<DataFile, 'size'>[]): number {
  return files.reduce((sum, file) => sum + file.size, 0);
}

/** Sorted by name, as the runtime lists them (`cx.data_files()`). */
export function sortFiles(files: readonly DataFile[]): DataFile[] {
  return [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// ---------------------------------------------------------------------------------------------------------------
// Previews
// ---------------------------------------------------------------------------------------------------------------

/** Rows of a CSV/TSV preview (after the header). */
export const PREVIEW_ROWS = 50;
/** Lines of a JSON or text preview. */
export const PREVIEW_LINES = 200;
/** How much of a file a preview reads. */
export const PREVIEW_BYTES = 512 * 1024;
const MAX_COLUMNS = 100;
const MAX_CELL = 500;
const MAX_LINE = 2000;

export type Preview =
  | { kind: 'table'; header: string[]; rows: string[][]; truncated: boolean }
  | { kind: 'text'; lines: string[]; truncated: boolean }
  | { kind: 'none'; reason: string };

/** Files that aren't text, by extension: no preview is attempted. */
const BINARY =
  /\.(npy|npz|xlsx?|parquet|feather|arrow|zip|gz|bz2|xz|zst|tar|pkl|pickle|h5|hdf5|nc|png|jpe?g|gif|webp|pdf)$/i;

/** A preview of a file's head: its first {@link PREVIEW_ROWS} rows as a table, or its first lines as text. */
export function previewOf(name: string, bytes: ArrayBuffer): Preview {
  if (BINARY.test(name)) {
    return {
      kind: 'none',
      reason: /\.np[yz]$/i.test(name)
        ? `A NumPy file: read it with np.load(cx.data("${name}")).`
        : "This file isn't text, so there is no preview.",
    };
  }
  if (bytes.byteLength === 0) return { kind: 'none', reason: 'This file is empty.' };
  const head = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, PREVIEW_BYTES));
  const cut = bytes.byteLength > head.byteLength;
  let text: string;
  try {
    // `stream` keeps a character cut at the end of the head from counting as invalid.
    text = new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: cut });
  } catch {
    return { kind: 'none', reason: "This file isn't UTF-8 text, so there is no preview." };
  }
  if (text.includes('\u0000')) {
    return { kind: 'none', reason: "This file isn't text, so there is no preview." };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const delimiter = /\.csv$/i.test(name) ? ',' : /\.(tsv|tab)$/i.test(name) ? '\t' : null;
  if (delimiter) {
    const { rows, complete } = parseDelimited(text, delimiter, PREVIEW_ROWS + 1, cut);
    const [header = [], ...body] = rows;
    const width = Math.max(header.length, ...body.map((row) => row.length));
    const pad = (row: string[]) =>
      Array.from({ length: Math.min(width, MAX_COLUMNS) }, (_, i) => row[i] ?? '');
    return {
      kind: 'table',
      header: pad(header),
      rows: body.map(pad),
      truncated: !complete || width > MAX_COLUMNS,
    };
  }
  const lines = text.split(/\r\n|\n|\r/);
  // A head cut mid-line: its last line is partial.
  if (cut) lines.pop();
  if (!cut && lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return {
    kind: 'text',
    lines: lines.slice(0, PREVIEW_LINES).map((line) => clip(line, MAX_LINE)),
    truncated: cut || lines.length > PREVIEW_LINES,
  };
}

/**
 * Splits delimited text (RFC 4180: fields in double quotes may hold the delimiter, line breaks and `""`) into at most
 * `maxRows` rows of at most {@link MAX_COLUMNS} cells of at most {@link MAX_CELL} characters. `complete` is false
 * when rows were left out (more than `maxRows`, or the text is the head of a longer file).
 */
export function parseDelimited(
  text: string,
  delimiter: string,
  maxRows: number,
  partial = false
): { rows: string[][]; complete: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let i = 0;
  const endCell = () => {
    if (row.length < MAX_COLUMNS) row.push(clip(cell, MAX_CELL));
    cell = '';
  };
  const endRow = () => {
    endCell();
    rows.push(row);
    row = [];
  };
  while (i < text.length) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else if (cell.length <= MAX_CELL) {
        cell += char;
      }
      i++;
      continue;
    }
    if (char === '"' && cell === '') {
      quoted = true;
    } else if (char === delimiter) {
      endCell();
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      endRow();
      if (rows.length >= maxRows) {
        return { rows, complete: !partial && text.slice(i + 1).trim() === '' };
      }
    } else if (cell.length <= MAX_CELL) {
      cell += char;
    }
    i++;
  }
  // The last row, unless the text ended with a line break (or, in a head of a longer file, it may be cut short).
  if (!partial && (cell !== '' || row.length > 0)) endRow();
  return { rows, complete: !partial };
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** A size for people: `25 MB`, `12.3 MB`, `840 KB`, `12 B`. */
export function formatBytes(bytes: number): string {
  return recordingBytes(bytes).replace(/\.0 (?=[MG]B$)/, ' ');
}

/** Two sizes to compare: in bytes when they would read the same rounded (`26,214,401 B` and `26,214,400 B`). */
export function compareBytes(size: number, limit: number): [string, string] {
  const [a, b] = [formatBytes(size), formatBytes(limit)];
  if (a !== b) return [a, b];
  const exact = (n: number) => `${formatNumber(n)} B`;
  return [exact(size), exact(limit)];
}
