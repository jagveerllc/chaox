import {
  Component,
  ElementRef,
  OnInit,
  OnDestroy,
  ViewChild,
  inject,
  input,
  output,
  effect,
  untracked,
} from '@angular/core';
import {
  Compartment,
  EditorSelection,
  EditorState,
  Extension,
  Prec,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Text,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  GutterMarker,
  gutter,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { search, searchKeymap } from '@codemirror/search';
import { syntaxHighlighting, bracketMatching, HighlightStyle } from '@codemirror/language';
import { python } from '@codemirror/lang-python';
import { tags } from '@lezer/highlight';
import { PageTheme } from '@/core/page-theme';
import { chaoxHelp } from './chaox-help';

// Chaox's editor theme: the kit's surfaces and the syntax colours in styles.css (--code-*).
const chaoxTheme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--code-bg)',
    color: 'var(--code-fg)',
  },
  '.cm-content': {
    caretColor: 'var(--code-fg)',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--code-fg)',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--code-bg)',
    color: 'var(--code-gutter-fg)',
    borderRight: '1px solid var(--color-line)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--code-active-line)',
    color: 'var(--code-fg)',
  },
  '.cm-activeLine': {
    backgroundColor: 'var(--code-active-line)',
  },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--code-selection)',
  },
  '.cm-line': {
    padding: '0 8px 0 6px',
  },
  '.cm-panels': {
    backgroundColor: 'var(--color-surface-2)',
    color: 'var(--color-fg)',
  },
  '.cm-panels.cm-panels-bottom': {
    borderTop: '1px solid var(--color-line)',
  },
  '.cm-panels .cm-textfield': {
    border: '1px solid var(--color-line-field)',
  },
  '.cm-searchMatch': {
    backgroundColor: 'color-mix(in srgb, var(--color-warning) 25%, transparent)',
  },
});

/** A line to mark: a run's failure or a check's problem. */
export interface LineMarker {
  line: number;
  severity: 'error' | 'warning';
  message: string;
}

const setMarkers = StateEffect.define<readonly LineMarker[]>();

/** A marker on the span of its line, so edits can move it. */
interface PlacedMarker {
  from: number;
  to: number;
  severity: LineMarker['severity'];
  message: string;
}

/** One marker per line inside the document (errors win), placed on their lines. */
function place(markers: readonly LineMarker[], doc: Text): PlacedMarker[] {
  const byNumber = new Map<number, LineMarker>();
  for (const marker of markers) {
    if (!Number.isInteger(marker.line) || marker.line < 1 || marker.line > doc.lines) continue;
    const existing = byNumber.get(marker.line);
    if (!existing || (existing.severity === 'warning' && marker.severity === 'error')) {
      byNumber.set(marker.line, marker);
    }
  }
  return [...byNumber.values()]
    .sort((a, b) => a.line - b.line)
    .map((marker) => {
      const line = doc.line(marker.line);
      return { from: line.from, to: line.to, severity: marker.severity, message: marker.message };
    });
}

/**
 * The marked lines. Edits move them with their text; a marker whose own line is edited goes, since its message
 * described the old code.
 */
const markersField = StateField.define<readonly PlacedMarker[]>({
  create: () => [],
  update(markers, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setMarkers)) return place(effect.value, transaction.state.doc);
    }
    if (!transaction.docChanged || markers.length === 0) return markers;
    return markers
      .filter((marker) => !transaction.changes.touchesRange(marker.from, marker.to))
      .map((marker) => {
        const line = transaction.state.doc.lineAt(transaction.changes.mapPos(marker.from));
        return { ...marker, from: line.from, to: line.to };
      });
  },
});

const errorLine = Decoration.line({ class: 'cm-marked-line cm-marked-error' });
const warningLine = Decoration.line({ class: 'cm-marked-line cm-marked-warning' });

class SeverityMarker extends GutterMarker {
  constructor(
    readonly severity: LineMarker['severity'],
    readonly message: string
  ) {
    super();
  }
  override eq(other: SeverityMarker): boolean {
    return other.severity === this.severity && other.message === this.message;
  }
  override toDOM(): Node {
    const dot = document.createElement('span');
    dot.className = `cm-marker-dot cm-marker-${this.severity}`;
    dot.title = this.message;
    return dot;
  }
}

/** Marked lines: a tint on the line and a dot in a gutter (with the message as its title). */
function markerExtensions(): Extension {
  const decorations = EditorView.decorations.compute([markersField], (state): DecorationSet => {
    const builder = new RangeSetBuilder<Decoration>();
    for (const marker of state.field(markersField)) {
      builder.add(marker.from, marker.from, marker.severity === 'error' ? errorLine : warningLine);
    }
    return builder.finish();
  });
  const markerGutter = gutter({
    class: 'cm-marker-gutter',
    markers: (view) => {
      const builder = new RangeSetBuilder<GutterMarker>();
      for (const marker of view.state.field(markersField)) {
        builder.add(marker.from, marker.from, new SeverityMarker(marker.severity, marker.message));
      }
      return builder.finish();
    },
    initialSpacer: () => new SeverityMarker('warning', ''),
  });
  return [markersField, decorations, markerGutter];
}

const chaoxHighlighting = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--code-keyword)', fontWeight: '600' },
  { tag: tags.controlKeyword, color: 'var(--code-keyword)', fontWeight: '600' },
  { tag: tags.operator, color: 'var(--code-operator)' },
  { tag: tags.punctuation, color: 'var(--code-punctuation)' },
  { tag: tags.bracket, color: 'var(--code-punctuation)' },
  { tag: tags.string, color: 'var(--code-string)' },
  { tag: tags.number, color: 'var(--code-number)' },
  { tag: tags.bool, color: 'var(--code-number)' },
  { tag: tags.null, color: 'var(--code-number)' },
  { tag: tags.function(tags.variableName), color: 'var(--code-function)' },
  { tag: tags.definition(tags.variableName), color: 'var(--code-fg)' },
  { tag: tags.variableName, color: 'var(--code-fg)' },
  { tag: tags.className, color: 'var(--code-type)' },
  { tag: tags.typeName, color: 'var(--code-type)' },
  { tag: tags.comment, color: 'var(--code-comment)', fontStyle: 'italic' },
  { tag: tags.lineComment, color: 'var(--code-comment)', fontStyle: 'italic' },
  { tag: tags.blockComment, color: 'var(--code-comment)', fontStyle: 'italic' },
  { tag: tags.docComment, color: 'var(--code-comment)', fontStyle: 'italic' },
  { tag: tags.propertyName, color: 'var(--code-property)' },
  { tag: tags.attributeName, color: 'var(--code-string)' },
  { tag: tags.namespace, color: 'var(--code-type)' },
  { tag: tags.macroName, color: 'var(--code-keyword)' },
  { tag: tags.special(tags.variableName), color: 'var(--code-special)' },
]);

let editorCount = 0;

/**
 * A CodeMirror editor for a simulation's Python source, with marked lines (a failure's, a check's problems)
 * and go-to-line.
 */
@Component({
  selector: 'app-code-editor',
  template: `<div #editorContainer class="code-editor-container"></div>
    <span class="sr-only" [id]="hintId"
      >Tab indents. To leave the code, press Escape, then Tab.</span
    >`,
  styles: `
    :host {
      display: block;
      width: 100%;
      height: 100%;
      min-width: 0;
      min-height: 0;
    }

    /*
     * Fills the host, however short; the editor scrolls inside it both ways, so every line and the horizontal
     * scrollbar stay reachable. The workbench sets the page's minimum height, not the editor.
     */
    .code-editor-container {
      width: 100%;
      height: 100%;
      min-height: 0;
      overflow: hidden;
      background: var(--code-bg);
    }

    :host ::ng-deep .cm-editor {
      height: 100%;
      font-size: 13.5px;
    }

    :host ::ng-deep .cm-editor.cm-focused {
      outline: 2px solid var(--color-accent-fg);
      outline-offset: -2px;
    }

    :host ::ng-deep .cm-scroller {
      overflow: auto;
      font-family: var(--font-mono);
      line-height: 1.6;
    }

    :host ::ng-deep .cm-marked-error {
      background-color: color-mix(in srgb, var(--color-danger) 16%, transparent);
    }
    :host ::ng-deep .cm-marked-warning {
      background-color: color-mix(in srgb, var(--color-warning) 12%, transparent);
    }
    :host ::ng-deep .cm-marker-gutter .cm-gutterElement {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 10px;
      padding-left: 4px;
    }
    :host ::ng-deep .cm-marker-dot {
      display: block;
      width: 7px;
      height: 7px;
      border-radius: 9999px;
    }
    :host ::ng-deep .cm-marker-error {
      background: var(--color-danger-fg);
    }
    :host ::ng-deep .cm-marker-warning {
      background: var(--color-warning-fg);
    }
  `,
})
export class CodeEditorComponent implements OnInit, OnDestroy {
  @ViewChild('editorContainer', { static: true })
  editorContainer!: ElementRef<HTMLDivElement>;

  /** The code content */
  readonly code = input<string>('');

  /** Read-only mode */
  readonly readonly = input<boolean>(false);

  /** The editor's accessible name (its text box has no visible label of its own). */
  readonly label = input<string>('Code');

  /** Lines to mark: a run's failure, a check's problems. */
  readonly markers = input<readonly LineMarker[]>([]);

  /** Emits when code changes */
  readonly codeChange = output<string>();

  /** Emits on save (Cmd+S / Ctrl+S) */
  readonly save = output<string>();

  /**
   * Emits on run (Cmd+Enter / Ctrl+Enter). The editor takes the key before CodeMirror's own binding (which
   * would insert a blank line) and keeps it from reaching the page.
   */
  readonly run = output<void>();

  private view: EditorView | null = null;
  private lastEmittedCode = '';
  private lastExternalCode = '';
  private skipConfigEffect = true;
  private readonly readonlyCompartment = new Compartment();
  private readonly labelCompartment = new Compartment();
  private readonly themeCompartment = new Compartment();
  private readonly theme = inject(PageTheme);
  /** The hint's id: unique per editor on the page. */
  readonly hintId = `code-editor-hint-${++editorCount}`;

  constructor() {
    effect(() => {
      const newCode = this.code();

      if (newCode === this.lastEmittedCode) {
        return;
      }

      if (newCode === this.lastExternalCode) {
        return;
      }

      this.lastExternalCode = newCode;

      const view = untracked(() => this.view);
      if (!view) return;
      const currentDoc = view.state.doc.toString();
      if (newCode !== currentDoc) {
        view.dispatch({
          changes: {
            from: 0,
            to: view.state.doc.length,
            insert: newCode,
          },
        });
      }
    });

    effect(() => {
      const isReadonly = this.readonly();
      if (untracked(() => this.skipConfigEffect)) {
        this.skipConfigEffect = false;
        return;
      }
      const view = untracked(() => this.view);
      if (!view) return;
      view.dispatch({
        effects: this.readonlyCompartment.reconfigure(EditorState.readOnly.of(isReadonly)),
      });
    });

    effect(() => {
      const label = this.label();
      const isReadonly = this.readonly();
      const view = untracked(() => this.view);
      view?.dispatch({
        effects: this.labelCompartment.reconfigure(this.labelExtension(label, isReadonly)),
      });
    });

    effect(() => {
      const theme = this.themeExtension();
      const view = untracked(() => this.view);
      view?.dispatch({ effects: this.themeCompartment.reconfigure(theme) });
    });

    effect(() => {
      const markers = this.markers();
      const view = untracked(() => this.view);
      view?.dispatch({ effects: setMarkers.of(markers) });
    });
  }

  ngOnInit(): void {
    this.createEditor();
  }

  ngOnDestroy(): void {
    this.destroyEditor();
  }

  private createEditor(): void {
    const extensions = this.buildExtensions();
    const initialCode = this.code();

    const state = EditorState.create({
      doc: initialCode,
      extensions,
    });

    this.view = new EditorView({
      state,
      parent: this.editorContainer.nativeElement,
    });
    this.view.dispatch({ effects: setMarkers.of(this.markers()) });

    // Initialize tracking variables
    this.lastEmittedCode = initialCode;
    this.lastExternalCode = initialCode;
  }

  private destroyEditor(): void {
    if (this.view) {
      this.view.destroy();
      this.view = null;
    }
  }

  /** The colours come from tokens; this is for what CodeMirror draws itself, such as its search panel. */
  private themeExtension(): Extension {
    return EditorView.darkTheme.of(this.theme.current() === 'dark');
  }

  private buildExtensions(): Extension[] {
    const extensions: Extension[] = [
      // Basic setup
      lineNumbers(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      history(),
      bracketMatching(),

      // Keymaps
      // Before the default keymap, whose Mod-Enter inserts a blank line.
      Prec.high(
        keymap.of([
          {
            key: 'Mod-Enter',
            run: () => {
              this.run.emit();
              return true;
            },
            stopPropagation: true,
          },
        ])
      ),
      keymap.of([
        ...defaultKeymap,
        ...historyKeymap,
        ...searchKeymap,
        indentWithTab,
        // Save command
        {
          key: 'Mod-s',
          run: () => {
            if (this.view) {
              this.save.emit(this.view.state.doc.toString());
            }
            return true;
          },
        },
      ]),

      // Search panel
      search(),

      chaoxTheme,
      this.themeCompartment.of(this.themeExtension()),
      syntaxHighlighting(chaoxHighlighting),
      python(),
      chaoxHelp(),
      markerExtensions(),
      this.readonlyCompartment.of(EditorState.readOnly.of(this.readonly())),
      this.labelCompartment.of(this.labelExtension(this.label(), this.readonly())),

      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const newCode = update.state.doc.toString();
          this.lastEmittedCode = newCode;
          this.codeChange.emit(newCode);
        }
      }),
    ];

    return extensions;
  }

  /**
   * The text box's name, and a tab stop on it. CodeMirror's content is a contenteditable element, which keyboards
   * reach but checkers (axe's scrollable-region-focusable) don't count as focusable, so the scroller around it would
   * look unreachable; the explicit tabindex says what browsers already do. Where the code can be edited, Tab indents
   * (indentWithTab), so the text box is described with the way out: Escape, then Tab within two seconds, moves focus
   * on (CodeMirror's tab focus mode; Ctrl+M, Shift+Alt+M on a Mac, toggles it). Read-only code lets Tab move focus
   * as usual.
   */
  private labelExtension(label: string, isReadonly: boolean): Extension {
    return EditorView.contentAttributes.of({
      'aria-label': label,
      tabindex: '0',
      ...(isReadonly ? {} : { 'aria-describedby': this.hintId }),
    });
  }

  /**
   * Focus the editor.
   */
  focus(): void {
    this.view?.focus();
  }

  /**
   * Get current code content.
   */
  getCode(): string {
    return this.view?.state.doc.toString() ?? '';
  }

  /**
   * Replaces the whole document with `code` as an edit (it emits `codeChange`, and ⌘Z / Ctrl+Z undoes it). False
   * when the editor isn't there yet.
   */
  replaceCode(code: string): boolean {
    const view = this.view;
    if (!view) return false;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: code },
      selection: EditorSelection.cursor(0),
      scrollIntoView: true,
    });
    return true;
  }

  /** Puts the cursor at the start of `line` (1-based, clamped to the document), scrolls to it and focuses. */
  goToLine(line: number): void {
    const view = this.view;
    if (!view) return;
    const number = Math.min(Math.max(1, Math.floor(line) || 1), view.state.doc.lines);
    const target = view.state.doc.line(number);
    view.dispatch({
      selection: EditorSelection.cursor(target.from),
      effects: EditorView.scrollIntoView(target.from, { y: 'center' }),
    });
    view.focus();
  }
}
