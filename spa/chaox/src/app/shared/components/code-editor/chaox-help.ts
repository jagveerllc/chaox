import {
  type Completion,
  type CompletionContext,
  type CompletionResult,
  acceptCompletion,
  autocompletion,
  closeCompletion,
  completionKeymap,
  completionStatus,
  selectedCompletion,
} from '@codemirror/autocomplete';
import { globalCompletion, localCompletionSource } from '@codemirror/lang-python';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { type EditorState, type Extension, Prec, StateEffect, StateField } from '@codemirror/state';
import { EditorView, type Tooltip, hoverTooltip, keymap, showTooltip } from '@codemirror/view';
import api from './chaox-api.json';

/** A function a simulation calls as `cx.name(…)`. Text in backquotes is code. */
export interface ApiFunction {
  name: string;
  group: string;
  params: { name: string; default?: string }[];
  doc: string[];
}

/**
 * What the editor suggests and explains, and the panel below it lists. scripts/generate-docs.py writes it from the
 * runtime: the functions' signatures and docstrings, the guide's table of `sim` and the supported packages.
 */
export const chaoxApi: {
  functions: ApiFunction[];
  sim: { name: string; doc: string }[];
  packages: { module: string; name: string; version: string }[];
} = api;

/** The function as one calls it, optional arguments with their default: `cx.metric(name, value, group=, unit=)`. */
export function signature(fn: ApiFunction): string {
  const params = fn.params.map((p) =>
    p.default === undefined ? p.name : `${p.name}=${p.default === 'None' ? '' : p.default}`
  );
  return `cx.${fn.name}(${params.join(', ')})`;
}

/** The docs' text in runs, those in backquotes marked as code. */
export function runs(text: string): { text: string; code: boolean }[] {
  return text
    .split('`')
    .map((part, index) => ({ text: part, code: index % 2 === 1 }))
    .filter((run) => run.text);
}

const functionNamed = (name: string) => chaoxApi.functions.find((fn) => fn.name === name);

/** The names simulations import the packages under. */
const ALIASES: Record<string, string> = { chaox: 'cx', numpy: 'np', pandas: 'pd', networkx: 'nx' };

/** An explanation: what is called or read, and what it does. */
function explanation(title: string, doc: readonly string[]): HTMLElement {
  const dom = document.createElement('div');
  dom.className = 'cm-chaox-help';
  const heading = dom.appendChild(document.createElement('code'));
  heading.className = 'cm-chaox-help-title';
  heading.textContent = title;
  for (const paragraph of doc) {
    const p = dom.appendChild(document.createElement('p'));
    for (const run of runs(paragraph)) {
      p.appendChild(document.createElement(run.code ? 'code' : 'span')).textContent = run.text;
    }
  }
  return dom;
}

/** Puts the cursor between the parentheses, unless the call has them already. */
function applyCall(view: EditorView, completion: Completion, from: number, to: number): void {
  const called = view.state.sliceDoc(to, to + 1) === '(';
  view.dispatch({
    changes: { from, to, insert: called ? completion.label : `${completion.label}()` },
    selection: { anchor: from + completion.label.length + 1 },
    userEvent: 'input.complete',
  });
}

const functionCompletions: Completion[] = chaoxApi.functions.map((fn, index) => ({
  label: fn.name,
  // In the list's order, not the alphabet's.
  boost: -index,
  type: 'function',
  section: {
    name: fn.group,
    rank: chaoxApi.functions.findIndex((other) => other.group === fn.group),
  },
  info: () => explanation(signature(fn), fn.doc),
  apply: applyCall,
}));

const simCompletions: Completion[] = chaoxApi.sim.map(({ name, doc }) => ({
  label: name,
  type: 'property',
  info: () => explanation(`sim.${name}`, [doc]),
}));

function moduleCompletions(statement: string): Completion[] {
  return ['chaox', ...chaoxApi.packages.map((p) => p.module)].map((module) => ({
    label: module,
    type: 'namespace',
    apply: statement === 'import' && ALIASES[module] ? `${module} as ${ALIASES[module]}` : module,
  }));
}

/**
 * The code's structure up to a position. After a change CodeMirror parses for 20 ms and leaves the rest for later, so
 * on a busy computer the plain tree can end before the cursor.
 */
const structure = (state: EditorState, upto: number) =>
  ensureSyntaxTree(state, upto, 100) ?? syntaxTree(state);

/** The simulation's own parameters: what it passes to cx.params(), with the values it gives them. */
function declaredParams(state: EditorState): Completion[] {
  const declared: Completion[] = [];
  structure(state, state.doc.length).iterate({
    enter: ({ node }) => {
      if (node.name !== 'ArgList' || calledFunction(state, node) !== 'params') return;
      for (const name of node.getChildren('VariableName')) {
        const value = name.nextSibling?.name === 'AssignOp' ? name.nextSibling.nextSibling : null;
        if (value) {
          declared.push({
            label: state.sliceDoc(name.from, name.to),
            type: 'property',
            detail: state.sliceDoc(value.from, value.to).replace(/\s+/g, ' ').slice(0, 60),
          });
        }
      }
    },
  });
  return declared;
}

/** What the simulation itself keeps on `sim`. */
function ownAttributes(state: EditorState): Completion[] {
  const reserved = new Set(chaoxApi.sim.map((attribute) => attribute.name));
  const names = [...state.doc.toString().matchAll(/\bsim\.(\w+)\s*=(?!=)/g)].map((m) => m[1]);
  return [...new Set(names)]
    .filter((name) => !reserved.has(name))
    .map((label) => ({ label, type: 'variable' }));
}

type SyntaxNode = ReturnType<ReturnType<typeof syntaxTree>['resolveInner']>;

/** The `cx.` function whose arguments these are. */
function calledFunction(state: EditorState, argList: SyntaxNode): string | null {
  const callee = argList.prevSibling;
  return (callee && /^cx\.(\w+)$/.exec(state.sliceDoc(callee.from, callee.to))?.[1]) ?? null;
}

/** The brackets around a position, from the inside out. A closed pair that ends there isn't around it. */
function* bracketsAround(state: EditorState, pos: number): Generator<SyntaxNode> {
  for (
    let node: SyntaxNode | null = structure(state, pos).resolveInner(pos, -1);
    node;
    node = node.parent
  ) {
    if (!/^[([{]/.test(state.sliceDoc(node.from, node.from + 1))) continue;
    const last = node.lastChild;
    if (last && node.to === pos && /^[)\]}]$/.test(last.name)) continue;
    yield node;
  }
}

/** The optional arguments that the call around the position doesn't have yet. */
function argumentCompletions(state: EditorState, pos: number): Completion[] {
  const brackets = bracketsAround(state, pos).next().value;
  const fn = brackets?.name === 'ArgList' && functionNamed(calledFunction(state, brackets) ?? '');
  if (!fn) return [];
  const given = brackets
    .getChildren('VariableName')
    .filter((name: SyntaxNode) => name.nextSibling?.name === 'AssignOp')
    .map((name: SyntaxNode) => state.sliceDoc(name.from, name.to));
  return fn.params
    .filter((param) => param.default !== undefined && !given.includes(param.name))
    .map((param) => ({
      label: `${param.name}=`,
      type: 'property',
      detail: param.default === 'None' ? undefined : param.default,
      boost: 1,
    }));
}

/** Whether the position is in a string or a comment; the braces of an f-string hold code. */
function inText(state: EditorState, pos: number): boolean {
  for (
    let node: SyntaxNode | null = structure(state, pos).resolveInner(pos, -1);
    node;
    node = node.parent
  ) {
    if (node.name === 'FormatReplacement') return false;
    if (/^(String|FormatString|Comment)$/.test(node.name)) return true;
  }
  return false;
}

/**
 * Chaox's functions after `cx.`, attributes after `sim.`, parameters after `params.`, packages after `import`, and a
 * call's optional arguments. Python's own words and the file's names come only when asked for (Ctrl+Space): while
 * typing, a list that takes the Enter key would be in the way.
 */
export function chaoxCompletions(
  context: CompletionContext
): CompletionResult | null | Promise<CompletionResult | null> {
  const { state, pos } = context;
  if (inText(state, pos)) return null;
  const word = context.matchBefore(/\w*$/)!;
  const result = (options: Completion[]) =>
    options.length > 0 ? { from: word.from, options, validFor: /^\w*$/ } : null;

  const before = state.sliceDoc(state.doc.lineAt(pos).from, word.from);
  const statement = /^\s*(import|from)\s+$/.exec(before);
  if (statement) return result(moduleCompletions(statement[1]));
  if (/\b(cx|chaox)\.$/.test(before)) return result(functionCompletions);
  if (/\bparams\.$/.test(before)) return result(declaredParams(state));
  if (/\bsim\.$/.test(before)) return result([...simCompletions, ...ownAttributes(state)]);
  if (/\.$/.test(before)) return null;

  if (word.from === pos && !context.explicit) return null;
  const options = argumentCompletions(state, pos);
  if (!context.explicit) return result(options);
  const python = [localCompletionSource(context), globalCompletion(context)].flatMap(
    (source) => (source as CompletionResult | null)?.options ?? []
  );
  return result([...options, ...python]);
}

/** Enter starts a new line when the word is complete already; otherwise it takes the suggestion. */
function acceptUnlessComplete(view: EditorView): boolean {
  const { doc, selection } = view.state;
  const { from, text } = doc.lineAt(selection.main.head);
  const word = /\w*$/.exec(text.slice(0, selection.main.head - from))![0];
  if (selectedCompletion(view.state)?.label !== word) return acceptCompletion(view);
  closeCompletion(view);
  return false;
}

const closeCallHelp = StateEffect.define<null>();

/** The call that is being written, explained above it: from its bracket or comma on, until the cursor leaves it. */
const callHelp = StateField.define<(Tooltip & { name: string }) | null>({
  create: () => null,
  update(shown, transaction) {
    if (transaction.effects.some((effect) => effect.is(closeCallHelp))) return null;
    if (!transaction.docChanged && !transaction.selection) return shown;
    if (!shown) {
      let opens = false;
      if (transaction.isUserEvent('input')) {
        transaction.changes.iterChanges((_from, _to, _fromNew, _toNew, inserted) => {
          opens ||= /[(,]/.test(inserted.toString());
        });
      }
      if (!opens) return null;
    }
    const { state } = transaction;
    for (const brackets of bracketsAround(state, state.selection.main.head)) {
      const fn =
        brackets.name === 'ArgList' && functionNamed(calledFunction(state, brackets) ?? '');
      if (!fn) continue;
      const pos = brackets.parent!.from;
      if (shown?.name === fn.name && shown.pos === pos) return shown;
      const create = () => ({ dom: explanation(signature(fn), fn.doc.slice(0, 1)) });
      return { name: fn.name, pos, above: true, create };
    }
    return null;
  },
  provide: (field) => showTooltip.from(field),
});

/**
 * Closes the list and the explanation. Only an open list uses the key up: without one, Escape is also the first half
 * of leaving the code (Escape, then Tab).
 */
function closeHelp(view: EditorView): boolean {
  const listed = completionStatus(view.state) === 'active';
  closeCompletion(view);
  if (view.state.field(callHelp)) view.dispatch({ effects: closeCallHelp.of(null) });
  return listed;
}

/** What a `cx.` function or a `sim.` attribute is, under the pointer. */
const hoverHelp = hoverTooltip((view, pos) => {
  const line = view.state.doc.lineAt(pos);
  for (const match of line.text.matchAll(/\b(cx|sim)\.(\w+)/g)) {
    const from = line.from + match.index;
    const end = from + match[0].length;
    if (pos < from || pos > end) continue;
    const fn = match[1] === 'cx' ? functionNamed(match[2]) : undefined;
    const attribute =
      match[1] === 'sim' ? chaoxApi.sim.find((other) => other.name === match[2]) : undefined;
    if (!fn && !attribute) return null;
    const dom = fn ? explanation(signature(fn), fn.doc) : explanation(match[0], [attribute!.doc]);
    return { pos: from, end, above: true, create: () => ({ dom }) };
  }
  return null;
});

const helpTheme = EditorView.theme({
  '.cm-tooltip': {
    backgroundColor: 'var(--color-surface-2)',
    color: 'var(--color-fg-2)',
    border: '1px solid var(--color-line-strong)',
    borderRadius: '8px',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    fontFamily: 'var(--font-mono)',
    fontSize: '13px',
    maxHeight: '16rem',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
    padding: '3px 8px',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > completion-section': {
    borderBottom: 'none',
    fontFamily: 'var(--font-sans)',
    fontSize: '12px',
    padding: '6px 8px 2px',
    color: 'var(--color-fg-3)',
    opacity: '1',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'var(--color-accent-soft)',
    color: 'var(--color-fg)',
  },
  '@media (forced-colors: active)': {
    '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': {
      outline: '2px solid Highlight',
      outlineOffset: '-2px',
    },
  },
  '.cm-completionMatchedText': {
    textDecoration: 'none',
    fontWeight: '600',
    color: 'var(--color-accent-fg)',
  },
  '.cm-completionDetail': {
    color: 'var(--color-fg-3)',
    fontStyle: 'normal',
  },
  '.cm-tooltip.cm-completionInfo': {
    padding: '0',
    maxWidth: '26rem',
  },
  '.cm-chaox-help': {
    maxWidth: '26rem',
    maxHeight: '16rem',
    overflowY: 'auto',
    padding: '8px 10px',
    fontFamily: 'var(--font-sans)',
    fontSize: '13px',
    lineHeight: '1.5',
  },
  '.cm-chaox-help p': { margin: '6px 0 0' },
  '.cm-chaox-help code': {
    fontFamily: 'var(--font-mono)',
    fontSize: '12px',
    color: 'var(--color-fg)',
    overflowWrap: 'anywhere',
  },
  '.cm-chaox-help-title': { display: 'block' },
});

/** Help with Chaox's API while writing: suggestions, the call at hand, and what is under the pointer. */
export function chaoxHelp(): Extension {
  return [
    autocompletion({ override: [chaoxCompletions], defaultKeymap: false, icons: false }),
    Prec.highest(
      keymap.of([
        { key: 'Enter', run: acceptUnlessComplete },
        { key: 'Tab', run: acceptCompletion },
        { key: 'Escape', run: closeHelp },
        ...completionKeymap.filter(({ key }) => key !== 'Enter' && key !== 'Escape'),
      ])
    ),
    callHelp,
    EditorView.domEventHandlers({
      blur: (_event, view) => {
        if (view.state.field(callHelp)) view.dispatch({ effects: closeCallHelp.of(null) });
      },
    }),
    hoverHelp,
    helpTheme,
  ];
}
