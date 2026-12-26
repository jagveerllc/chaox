import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import type { RunStatus, SweepStatus } from '@/api/types';
import { answered, provideTestChaox } from '@/core/testing';
import { EndNoticeComponent } from './end-notice.component';

async function render(status: RunStatus | SweepStatus = 'running', workspaceId = 'ws-1') {
  TestBed.configureTestingModule({ providers: [provideTestChaox()] });
  const fixture = TestBed.createComponent(EndNoticeComponent);
  fixture.componentRef.setInput('kind', 'run');
  fixture.componentRef.setInput('item', { id: 'r1', workspaceId, status });
  const settle = async () => {
    fixture.detectChanges();
    await answered();
    fixture.detectChanges();
  };
  await settle();
  const http = TestBed.inject(HttpTestingController);
  const box = () => (fixture.nativeElement as HTMLElement).querySelector('input');
  return { fixture, http, settle, box };
}

describe('EndNoticeComponent', () => {
  it('shows what was chosen and changes it', async () => {
    const { http, settle, box } = await render();
    expect(box()).toBeNull();
    http.expectOne('/api/end-notices').flush({ runIds: ['r1'], sweepIds: [] });
    await settle();
    expect(box()!.checked).toBe(true);

    box()!.click();
    http.expectOne({ method: 'DELETE', url: '/api/runs/r1/end-notice' }).flush(null);
    await settle();
    expect(box()!.checked).toBe(false);

    box()!.click();
    http
      .expectOne({ method: 'PUT', url: '/api/runs/r1/end-notice' })
      .flush({ title: 'This run has already ended.' }, { status: 409, statusText: 'Conflict' });
    await settle();
    expect(box()!.checked).toBe(false);
  });

  it('is for members, while the run or sweep goes on', async () => {
    for (const [status, workspaceId] of [
      ['completed', 'ws-1'],
      ['partial', 'ws-1'],
      ['running', 'elsewhere'],
    ] as const) {
      const { http, box } = await render(status, workspaceId);
      http.expectNone('/api/end-notices');
      expect(box()).toBeNull();
      TestBed.resetTestingModule();
    }
  });
});
