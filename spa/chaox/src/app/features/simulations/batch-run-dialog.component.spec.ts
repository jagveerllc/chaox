import { provideTestChaox, testWorkspace } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import type { CreateRunRequest, ParamJSON } from '@/api/types';
import { BatchRunDialogComponent } from './batch-run-dialog.component';

const SCHEMA: ParamJSON[] = [
  { name: 'n', kind: 'integer', default: 30, min: 1, max: 500 },
  { name: 'layout', kind: 'choice', default: 'grid', options: ['grid', 'random'] },
];

function render(
  limits: Record<string, number | null> = {},
  values: Record<string, unknown> | null = null
) {
  TestBed.configureTestingModule({
    imports: [BatchRunDialogComponent],
    providers: [
      provideTestChaox({
        settings: {
          runs: { maxCpuMillicores: 4000, maxMemoryMb: 8192, maxTimeLimitSeconds: 3600 },
        },
        workspaces: [
          testWorkspace({
            entitlements: { tier: 'team', features: ['cloud'], limits, included: true },
          }),
        ],
      }),
    ],
  });
  const fixture = TestBed.createComponent(BatchRunDialogComponent);
  fixture.componentRef.setInput('schema', SCHEMA);
  fixture.componentRef.setInput('values', values);
  fixture.componentRef.setInput('initialSteps', 2000);
  fixture.detectChanges();
  const component = fixture.componentInstance;
  const emitted: CreateRunRequest[] = [];
  component.confirmed.subscribe((request) => emitted.push(request));
  return { fixture, component, emitted, element: fixture.nativeElement as HTMLElement };
}

describe('BatchRunDialogComponent', () => {
  it('starts from the defaults, within the server caps', () => {
    const { component, emitted } = render();

    expect(component.maxMinutes()).toBe(60);
    component.submit();

    expect(emitted).toEqual([
      {
        kind: 'batch',
        timeLimitSeconds: 600,
        cpuMillicores: 1000,
        memoryMb: 2048,
        steps: 2000,
        params: { n: 30, layout: 'grid' },
      },
    ]);
  });

  it('repeats what changed while the live run went on, unless that is switched off', async () => {
    const { fixture, component, emitted, element } = render();
    expect(element.querySelector('[data-testid="repeat-changes"]')).toBeNull();
    const changes = [
      { step: 40, params: { n: 50 } },
      { step: 90, params: { n: 60 } },
    ];
    fixture.componentRef.setInput('changes', changes);
    fixture.detectChanges();
    await fixture.whenStable();
    const box = element.querySelector<HTMLInputElement>('[data-testid="repeat-changes"]')!;
    expect(box.closest('label')?.textContent).toContain('2 changes');
    expect(box.closest('label')?.textContent).toContain('step 40: n = 50; step 90: n = 60');

    component.submit();
    expect(emitted[0].changes).toEqual(changes);
    box.click();
    component.submit();
    expect(emitted[1].changes).toBeUndefined();
  });

  it("caps the time limit at the workspace's max_run_minutes", () => {
    const { component } = render({ max_run_minutes: 5 });

    expect(component.maxMinutes()).toBe(5);
    expect(component.minutes()).toBe(5);
    component.minutes.set(6);
    expect(component.problem()).toContain('from 1 to 5');
  });

  it('refuses a plan that allows no server runs', () => {
    const { component, emitted } = render({ max_run_minutes: 0 });

    component.submit();

    expect(component.problem()).toContain("doesn't allow server runs");
    expect(emitted).toEqual([]);
  });

  it('refuses resources past the caps', () => {
    const { component, emitted } = render();

    component.cores.set(8);
    expect(component.problem()).toContain('0.1 to 4 cores');
    component.cores.set(2.5);
    component.memory.set(100);
    expect(component.problem()).toContain('128 to 8192 MB');
    component.memory.set(4096);
    component.seed.set(-1);
    expect(component.problem()).toContain('seed');
    component.seed.set(42);
    component.submit();

    expect(emitted[0]).toMatchObject({ cpuMillicores: 2500, memoryMb: 4096, seed: 42 });
  });

  it("starts from the live run's values, and sends only the schema's parameters", () => {
    const { component, emitted } = render({}, { n: 99, stale: true });

    component.submit();

    expect(emitted[0].params).toEqual({ n: 99, layout: 'grid' });
  });

  it('shows a field per parameter', () => {
    const { element } = render();
    expect(element.querySelector('#batch-param-n')).not.toBeNull();
    expect(element.querySelector('#batch-param-layout')).not.toBeNull();
  });
});
