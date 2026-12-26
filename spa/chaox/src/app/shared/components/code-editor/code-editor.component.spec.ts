import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CodeEditorComponent } from './code-editor.component';

describe('CodeEditorComponent', () => {
  let component: CodeEditorComponent;
  let fixture: ComponentFixture<CodeEditorComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [CodeEditorComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(CodeEditorComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('should have a code input property', () => {
    expect(component.code).toBeDefined();
  });

  it('should have a readonly input property', () => {
    expect(component.readonly).toBeDefined();
  });

  it('should have a codeChange output', () => {
    expect(component.codeChange).toBeDefined();
  });

  it('should have a save output', () => {
    expect(component.save).toBeDefined();
  });

  it('should create editor view on init', () => {
    expect(component.getCode()).toBeDefined();
  });

  it('should return code from getCode method', () => {
    fixture.componentRef.setInput('code', 'test code');
    fixture.detectChanges();
    // Allow time for effect to run
    expect(component.getCode()).toBe('test code');
  });

  it('should have focus method', () => {
    expect(component.focus).toBeDefined();
    // Should not throw
    expect(() => component.focus()).not.toThrow();
  });

  it('names the code, is reachable by Tab, and says how to leave it', () => {
    const element = fixture.nativeElement as HTMLElement;
    const content = element.querySelector<HTMLElement>('.cm-content')!;
    expect(content.getAttribute('aria-label')).toBe('Code');
    expect(content.getAttribute('tabindex')).toBe('0');
    const hint = element.querySelector(`#${content.getAttribute('aria-describedby')}`);
    expect(hint?.textContent).toContain('press Escape, then Tab');

    fixture.componentRef.setInput('label', 'Simulation code');
    fixture.componentRef.setInput('readonly', true);
    fixture.detectChanges();
    expect(content.getAttribute('aria-label')).toBe('Simulation code');
    expect(content.getAttribute('aria-readonly')).toBe('true');
    // Tab doesn't indent read-only code, so there is nothing to explain.
    expect(content.hasAttribute('aria-describedby')).toBe(false);
  });

  it('gives each editor its own hint', () => {
    const other = TestBed.createComponent(CodeEditorComponent);
    other.detectChanges();
    expect(other.componentInstance.hintId).not.toBe(component.hintId);
    other.destroy();
  });

  it('marks error and warning lines, one per line, inside the document', () => {
    fixture.componentRef.setInput('code', 'a = 1\nb = 2\nc = 3');
    fixture.componentRef.setInput('markers', [
      { line: 2, severity: 'warning', message: 'unused' },
      { line: 2, severity: 'error', message: 'NameError' },
      { line: 9, severity: 'error', message: 'past the end' },
    ]);
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;
    const marked = element.querySelectorAll('.cm-marked-line');
    expect(marked).toHaveLength(1);
    expect(marked[0].classList).toContain('cm-marked-error');
    expect(marked[0].textContent).toBe('b = 2');
    expect(element.querySelector<HTMLElement>('.cm-marker-error')?.title).toBe('NameError');
  });

  it('moves the cursor to a line, clamped to the document', () => {
    fixture.componentRef.setInput('code', 'a = 1\nb = 2\nc = 3');
    fixture.detectChanges();
    const view = (
      component as unknown as { view: { state: { selection: { main: { head: number } } } } }
    ).view;

    component.goToLine(2);
    expect(view.state.selection.main.head).toBe(6);
    component.goToLine(40);
    expect(view.state.selection.main.head).toBe(12);
  });
  describe('Mod-Enter', () => {
    function press(ctrlKey: boolean, metaKey: boolean): { event: KeyboardEvent; outside: number } {
      let outside = 0;
      const count = () => outside++;
      document.addEventListener('keydown', count);
      const content = (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>(
        '.cm-content'
      )!;
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        ctrlKey,
        metaKey,
        bubbles: true,
        cancelable: true,
      });
      content.dispatchEvent(event);
      document.removeEventListener('keydown', count);
      return { event, outside };
    }

    it('emits run and leaves the code as it was', () => {
      fixture.componentRef.setInput('code', 'a = 1\nb = 2');
      fixture.detectChanges();
      const runs: unknown[] = [];
      component.run.subscribe(() => runs.push(1));

      // jsdom isn't a Mac: Mod is Ctrl.
      const { event, outside } = press(true, false);

      expect(runs).toHaveLength(1);
      expect(component.getCode()).toBe('a = 1\nb = 2');
      expect(event.defaultPrevented).toBe(true);
      // The page's own shortcut handler never sees it, so the run isn't toggled twice.
      expect(outside).toBe(0);
    });
  });

  describe('markers and edits', () => {
    function view() {
      return (component as unknown as { view: import('@codemirror/view').EditorView }).view;
    }
    const marked = () =>
      Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('.cm-marked-line')).map(
        (e) => e.textContent
      );

    beforeEach(() => {
      fixture.componentRef.setInput('code', 'a = 1\nb = 2\nc = 3');
      fixture.componentRef.setInput('markers', [
        { line: 3, severity: 'error', message: 'NameError' },
      ]);
      fixture.detectChanges();
    });

    it('moves a marker with its line when lines above change', () => {
      view().dispatch({ changes: { from: 0, insert: 'import math\n' } });

      expect(marked()).toEqual(['c = 3']);
      expect(view().state.doc.lineAt(view().state.doc.length).number).toBe(4);
    });

    it('drops a marker when its own line is edited', () => {
      const line = view().state.doc.line(3);
      view().dispatch({ changes: { from: line.from, to: line.to, insert: 'c = a + b' } });

      expect(marked()).toEqual([]);
    });
  });
});
