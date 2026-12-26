import { formatBytes } from '@/features/data-files/data-files';

/** What the "New simulation" dialog hands over; without source the server starts it from a small example. */
export interface NewSimulation {
  name: string;
  description?: string;
  sourceCode?: string;
  /** The first message to Chaox AI, sent once the editor opens. */
  prompt?: string;
  /** The Python file on GitHub that the source comes from. */
  gitHubUrl?: string;
  /** Data files the source reads. */
  files?: File[];
}

/** The longest name and description the API takes, and the most source (256 KiB). */
export const MAX_NAME_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 1000;
export const MAX_SOURCE_BYTES = 256 * 1024;
/** Where a name taken from a longer text ends. */
const SHORT_NAME_LENGTH = 60;

/** The module docstring: the first statement, triple-quoted (as the server reads the examples'). */
const DOCSTRING = /^(?:\s*#[^\n]*\n)*\s*[rRuU]?("""|''')([\s\S]*?)\1/;

/** A name from what someone wrote: its first line, cut between words. */
export function nameFrom(text: string): string {
  const line = text.trim().split('\n', 1)[0].trim();
  if (line.length <= SHORT_NAME_LENGTH) return line;
  const words = line.slice(0, SHORT_NAME_LENGTH + 1).replace(/\s+\S*$/, '');
  return `${words.slice(0, SHORT_NAME_LENGTH).replace(/[\s,;:.–-]+$/, '')}…`;
}

/** A Python file as a new simulation: named and described by its docstring, or named after the file. */
export async function fromPythonFile(file: File): Promise<NewSimulation> {
  if (file.size > MAX_SOURCE_BYTES)
    throw new Error(
      `${file.name} has ${formatBytes(file.size)}. A simulation's code can have at most ${formatBytes(MAX_SOURCE_BYTES)}.`
    );
  const sourceCode = (await file.text()).replace(/\r\n?/g, '\n');
  if (!sourceCode.trim() || sourceCode.includes('\0'))
    throw new Error(`${file.name} has no Python code in it.`);
  const [title = '', ...rest] = (DOCSTRING.exec(sourceCode)?.[2] ?? '').trim().split('\n');
  return {
    name: title.trim().slice(0, MAX_NAME_LENGTH) || file.name.replace(/\.py$/i, ''),
    description: rest.join(' ').replace(/\s+/g, ' ').trim().slice(0, MAX_DESCRIPTION_LENGTH),
    sourceCode,
  };
}
