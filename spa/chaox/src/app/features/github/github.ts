/**
 * Python files on GitHub: their links, and getting one with the data files it reads. The browser gets them itself, from
 * GitHub's host for files of public repositories, and sends it nothing about the person.
 */
import type { DataLimits } from '@/api/types';
import { checkUploads, formatBytes, isDataFileName } from '@/features/data-files/data-files';
import {
  MAX_SOURCE_BYTES,
  type NewSimulation,
  fromPythonFile,
} from '@/features/simulations/new-simulation';

/** A Python file in a repository. */
export interface GitHubFile {
  /** `owner/repository`. */
  repository: string;
  /** The branch, then the file's path in it, percent-encoded as in the link. */
  path: string;
}

/** What GitHub has for a link: a new simulation, and the data files it reads but GitHub doesn't have. */
export interface GitHubSimulation extends NewSimulation {
  sourceCode: string;
  files: File[];
  missing: string[];
}

export const GITHUB_LINK_HINT =
  'Open the Python file on GitHub and copy its address, like https://github.com/owner/repository/blob/main/sim.py.';

/** The links the API takes (`GitHubLink`). */
const LINK =
  /^https:\/\/github\.com\/[\w-]{1,39}\/[\w.-]{1,100}\/blob(?:\/[\w.~!$&'()*+,;=:@%-]+)+\/[\w.~!$&'()*+,;=:@%-]+\.py$/;
const MAX_LINK_LENGTH = 500;

/** How a file starts that stands for a large one: Git LFS keeps the file itself somewhere else. */
const LFS_POINTER = 'version https://git-lfs.github.com/spec/';

/** `cx.data("cities.csv")`: how the code names a data file. */
const DATA_FILE = /\bdata\(\s*(["'])([\w.-]+)\1/g;

/** The file a link opens, copied from GitHub's page of it or from its Raw button. Null for any other text. */
export function parseGitHubLink(text: string): GitHubFile | null {
  let url: URL;
  try {
    url = new URL(text.trim().replace(/^(?=(?:www\.)?github\.com\/)/, 'https://'));
  } catch {
    return null;
  }
  const [owner, repository, ...rest] = url.pathname.slice(1).split('/');
  if (url.hostname !== 'raw.githubusercontent.com') {
    const view = rest.shift();
    if (!/^(?:www\.)?github\.com$/.test(url.hostname) || (view !== 'blob' && view !== 'raw'))
      return null;
  }
  // GitHub's long name of a branch or tag.
  if (rest[0] === 'refs' && (rest[1] === 'heads' || rest[1] === 'tags')) rest.splice(0, 2);
  const file = { repository: `${owner}/${repository}`, path: rest.join('/') };
  const link = gitHubUrl(file);
  return LINK.test(link) && link.length <= MAX_LINK_LENGTH ? file : null;
}

/** The file's page on GitHub: the link a simulation keeps. */
export function gitHubUrl({ repository, path }: GitHubFile): string {
  return `https://github.com/${repository}/blob/${path}`;
}

export function fileName({ path }: GitHubFile): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** Markdown for the repository's readme: a badge that opens the file here. */
export function badgeMarkdown(origin: string, { repository, path }: GitHubFile): string {
  // A bracket would end the Markdown link early.
  const address = `${origin}/github/${repository}/blob/${path.replace(/\(/g, '%28').replace(/\)/g, '%29')}`;
  return `[![Open in Chaox](${origin}/open-in-chaox.svg)](${address})`;
}

/**
 * The file as GitHub has it now, with the data files that it names (`cx.data("cities.csv")`) from the `data` folder next
 * to it, where `chaox run` looks too. `limits` null: this server keeps no data files. Rejects with what to tell the person.
 */
export async function fetchSimulation(
  file: GitHubFile,
  limits: DataLimits | null
): Promise<GitHubSimulation> {
  const code = await download(file.repository, file.path, MAX_SOURCE_BYTES);
  if (!code)
    throw new Error(
      `GitHub shows no ${fileName(file)} at this address. It may have moved, or its repository is private.`
    );
  const simulation = await fromPythonFile(new File([code], fileName(file)));
  const sourceCode = simulation.sourceCode ?? '';
  const names = limits ? dataFileNames(sourceCode).slice(0, limits.maxFiles) : [];
  const folder = file.path.slice(0, file.path.lastIndexOf('/'));
  // A single remaining budget keeps parallel downloads from each consuming the whole allowance.
  const found: (File | null)[] = [];
  let remaining = limits?.maxTotalBytes ?? 0;
  if (limits) {
    for (const name of names) {
      const bytes = await download(
        file.repository,
        `${folder}/data/${name}`,
        Math.min(limits.maxFileBytes, remaining)
      );
      found.push(bytes && new File([bytes], name));
      remaining -= bytes?.byteLength ?? 0;
    }
  }
  const files = found.filter((it) => it !== null);
  const refused = limits && checkUploads([], files, limits).find((check) => !check.ok);
  if (refused && !refused.ok) throw new Error(`${refused.name}: ${refused.problem}`);
  return {
    ...simulation,
    sourceCode,
    gitHubUrl: gitHubUrl(file),
    files,
    missing: names.filter((_, i) => found[i] === null),
  };
}

/** The data files the code names, each once. */
export function dataFileNames(code: string): string[] {
  const names = Array.from(code.matchAll(DATA_FILE), ([, , name]) => name);
  return [...new Set(names)].filter(isDataFileName);
}

/** The bytes of a file in a public repository; null when there is none, or only a pointer to one in Git LFS. */
class FileTooLarge extends Error {}

async function download(
  repository: string,
  path: string,
  limit: number
): Promise<ArrayBuffer | null> {
  let status: number;
  try {
    const response = await fetch(`https://raw.githubusercontent.com/${repository}/${path}`, {
      signal: AbortSignal.timeout(30_000),
      cache: 'no-cache',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (response.ok) {
      const reader = response.body?.getReader();
      if (!reader) return null;
      const parts: Uint8Array[] = [];
      let size = 0;
      const check = async (length: number) => {
        if (length <= limit) return;
        await reader.cancel().catch(() => undefined);
        throw new FileTooLarge(
          `${fileName({ repository, path })}: It is ${formatBytes(length)} or larger. You can import up to ${formatBytes(limit)}.`
        );
      };
      const advertised = Number(response.headers.get('Content-Length'));
      if (Number.isFinite(advertised)) await check(advertised);
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        await check(size);
        parts.push(value);
      }
      const joined = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) {
        joined.set(part, offset);
        offset += part.byteLength;
      }
      const bytes = joined.buffer;
      const start = new TextDecoder().decode(bytes.slice(0, LFS_POINTER.length));
      return start === LFS_POINTER ? null : bytes;
    }
    status = response.status;
  } catch (error) {
    if (error instanceof FileTooLarge) throw error;
    throw new Error("GitHub couldn't be reached. Try again.", { cause: error });
  }
  if (status === 404) return null;
  throw new Error(
    status === 429
      ? 'GitHub gets too many requests from your network. Try again in a few minutes.'
      : `GitHub couldn't send the file (${status}). Try again.`
  );
}
