import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { RouteReuseStrategy, Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { ConfirmService, trackUnsavedChanges, unsavedChangesGuard } from '@jagveerllc/platform/ui';
import { EditorReuse } from './editor-reuse';

@Component({ template: '' })
class EditorProbe {
  buffer = '';
  readonly unsaved = trackUnsavedChanges(() => !!this.buffer);
}

describe('EditorReuse', () => {
  it('reopens a viewer or embed for a new pin, preset, recording or model', async () => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter(
          ['simulations/:id', 'embed/:id'].map((path) => ({
            path,
            component: EditorProbe,
            data: { playerLink: true },
          }))
        ),
        { provide: RouteReuseStrategy, useClass: EditorReuse },
      ],
    });
    const harness = await RouterTestingHarness.create();
    for (const prefix of ['simulations', 'embed']) {
      let previous = await harness.navigateByUrl('/' + prefix + '/a?version=1', EditorProbe);
      for (const link of [
        'a?version=2',
        'a?version=2&seed=8',
        'a?version=2&seed=8&p.n=4',
        'a?version=2&seed=8&p.n=4&steps=80',
        'a?version=2&seed=8&p.n=4&steps=80&dt=0.04',
        'a',
        'a?run=first',
        'a?run=second',
        'b?run=second',
      ]) {
        const next = await harness.navigateByUrl('/' + prefix + '/' + link, EditorProbe);
        expect(next).not.toBe(previous);
        previous = next;
      }
      expect(await harness.navigateByUrl('/' + prefix + '/b', EditorProbe)).toBe(previous);
    }
  });

  it('keeps the editor on query changes or Stay and disposes it on a confirmed ID change', async () => {
    const ask = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          {
            path: 'w/:slug/simulations/:id',
            component: EditorProbe,
            canDeactivate: [unsavedChangesGuard],
          },
          { path: 'other/:id', component: EditorProbe },
        ]),
        { provide: ConfirmService, useValue: { ask } },
        { provide: RouteReuseStrategy, useClass: EditorReuse },
      ],
    });
    const harness = await RouterTestingHarness.create();
    const editor = await harness.navigateByUrl('/w/me/simulations/a', EditorProbe);
    editor.buffer = 'private changes';
    expect(await harness.navigateByUrl('/w/me/simulations/a?sweep=1', EditorProbe)).toBe(editor);
    expect(ask).not.toHaveBeenCalled();
    expect(await TestBed.inject(Router).navigateByUrl('/w/me/simulations/b')).toBe(false);
    expect(editor.buffer).toBe('private changes');
    const next = await harness.navigateByUrl('/w/me/simulations/b', EditorProbe);
    expect(next).not.toBe(editor);
    expect(next.buffer).toBe('');
    expect(ask).toHaveBeenCalledTimes(2);

    // Unrelated routes retain Angular's default behavior.
    const other = await harness.navigateByUrl('/other/one', EditorProbe);
    expect(await harness.navigateByUrl('/other/two', EditorProbe)).toBe(other);
  });
});
