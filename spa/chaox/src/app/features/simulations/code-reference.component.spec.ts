import { TestBed } from '@angular/core/testing';
import { chaoxApi } from '@/shared/components/code-editor/chaox-help';
import { CodeReferenceComponent } from './code-reference.component';

describe('CodeReferenceComponent', () => {
  it('opens a list of the functions, the sim object and the packages', () => {
    const fixture = TestBed.createComponent(CodeReferenceComponent);
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const button = element.querySelector('button')!;
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(element.querySelector('[role="region"]')).toBeNull();

    button.click();
    fixture.detectChanges();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(element.querySelectorAll('details')).toHaveLength(chaoxApi.functions.length);
    const summaries = [...element.querySelectorAll('summary')].map((summary) =>
      summary.textContent?.replace(/\s+/g, ' ').trim()
    );
    expect(summaries).toContain('cx.points Show points in 2D');
    expect(summaries).toContain('cx.number A real-valued parameter');
    const text = element.textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('sim.rng a seeded numpy.random.Generator');
    expect(text).toMatch(
      /numpy [\d.]+, scipy [\d.]+, .* and mesa [\d.]+\. Others can’t be installed/
    );
  });
});
