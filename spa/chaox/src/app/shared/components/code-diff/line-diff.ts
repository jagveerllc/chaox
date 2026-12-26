/** One line of a diff: kept, added (in the new text only) or removed (in the old text only). */
export interface DiffLine {
  kind: 'same' | 'add' | 'remove';
  text: string;
  /** 1-based line in the old text (null for an added line). */
  oldLine: number | null;
  /** 1-based line in the new text (null for a removed line). */
  newLine: number | null;
}

/** A run of unchanged lines left out of the view. */
export interface DiffGap {
  kind: 'gap';
  lines: number;
}

export interface LineDiff {
  lines: DiffLine[];
  added: number;
  removed: number;
  /** The texts were too large or too different to compare line by line. */
  tooLarge: boolean;
}

/** The most cells of the comparison table (lines of the changed middle, old × new). */
const MAX_CELLS = 4_000_000;

function split(text: string): string[] {
  if (text === '') return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * A line diff of `before` → `after`: the common start and end are kept as they are, and the changed middle is a
 * longest common subsequence (removed lines before added ones in each change). Texts whose middles are too large to
 * compare (over 4 million line pairs) come back as `tooLarge`, with every old line removed and every new line added.
 */
export function diffLines(before: string, after: string): LineDiff {
  const a = split(before);
  const b = split(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const lines: DiffLine[] = [];
  for (let i = 0; i < start; i++)
    lines.push({ kind: 'same', text: a[i], oldLine: i + 1, newLine: i + 1 });

  const n = endA - start;
  const m = endB - start;
  const tooLarge = n * m > MAX_CELLS;
  if (tooLarge) {
    for (let i = start; i < endA; i++)
      lines.push({ kind: 'remove', text: a[i], oldLine: i + 1, newLine: null });
    for (let j = start; j < endB; j++)
      lines.push({ kind: 'add', text: b[j], oldLine: null, newLine: j + 1 });
  } else if (n > 0 || m > 0) {
    // lcs[i][j]: the longest common subsequence of a[start + i..] and b[start + j..].
    const width = m + 1;
    const lcs = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * width + j] =
          a[start + i] === b[start + j]
            ? lcs[(i + 1) * width + j + 1] + 1
            : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) {
        lines.push({
          kind: 'same',
          text: a[start + i],
          oldLine: start + i + 1,
          newLine: start + j + 1,
        });
        i++;
        j++;
      } else if (j >= m || (i < n && lcs[(i + 1) * width + j] >= lcs[i * width + j + 1])) {
        lines.push({ kind: 'remove', text: a[start + i], oldLine: start + i + 1, newLine: null });
        i++;
      } else {
        lines.push({ kind: 'add', text: b[start + j], oldLine: null, newLine: start + j + 1 });
        j++;
      }
    }
  }

  for (let k = 0; k < a.length - endA; k++) {
    lines.push({ kind: 'same', text: a[endA + k], oldLine: endA + k + 1, newLine: endB + k + 1 });
  }
  return {
    lines,
    added: lines.filter((line) => line.kind === 'add').length,
    removed: lines.filter((line) => line.kind === 'remove').length,
    tooLarge,
  };
}

/**
 * The changed lines with `context` unchanged lines around each change; longer unchanged runs become gaps. No
 * changes: no lines.
 */
export function withContext(diff: LineDiff, context = 3): (DiffLine | DiffGap)[] {
  const { lines } = diff;
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((line, index) => {
    if (line.kind === 'same') return;
    for (
      let k = Math.max(0, index - context);
      k <= Math.min(lines.length - 1, index + context);
      k++
    )
      keep[k] = true;
  });
  const view: (DiffLine | DiffGap)[] = [];
  let skipped = 0;
  lines.forEach((line, index) => {
    if (keep[index]) {
      if (skipped > 0) view.push({ kind: 'gap', lines: skipped });
      skipped = 0;
      view.push(line);
    } else {
      skipped++;
    }
  });
  if (skipped > 0 && view.length > 0) view.push({ kind: 'gap', lines: skipped });
  return view;
}
