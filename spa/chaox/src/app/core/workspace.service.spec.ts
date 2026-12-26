import { TestBed } from '@angular/core/testing';
import { type TestOptions, provideTestChaox, testWorkspace } from './testing';
import { WorkspaceService } from './workspace.service';

function service(features: string[], settings: TestOptions['settings'] = {}) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideTestChaox({ settings, workspaces: [testWorkspace({ entitlements: { features } })] }),
    ],
  });
  return TestBed.inject(WorkspaceService);
}

describe('WorkspaceService', () => {
  it('offers AI when the server has a model and the plan has the feature', () => {
    expect(service(['ai']).aiAvailable()).toBe(true);
    expect(service([]).aiAvailable()).toBe(false);
    expect(service(['ai'], { ai: { models: [] } }).aiAvailable()).toBe(false);
  });

  it('offers server runs when the server has them and the plan too', () => {
    expect(service(['cloud']).serverRunsAvailable()).toBe(true);
    expect(service([]).serverRunsAvailable()).toBe(false);
    expect(service([]).serverRunsUnavailableMessage()).toContain('plan');
    const off = service(['cloud'], { runs: { onServer: false } });
    expect(off.serverRunsAvailable()).toBe(false);
    expect(off.serverRunsUnavailableMessage()).toContain('not available on this server');
  });
});
