import { Injectable } from '@angular/core';
import type { ActivatedRouteSnapshot } from '@angular/router';
import { WorkspaceReuse } from '@jagveerllc/platform/shell';
import { unsavedChangesGuard } from '@jagveerllc/platform/ui';
import { isPresetKey } from './param-link';

/**
 * Angular keeps a page's component when only the address's ID or query changes. An editor and a player start anew for
 * another simulation, and a player for a link with other presets, another version or another moment to show.
 */
@Injectable()
export class EditorReuse extends WorkspaceReuse {
  override shouldReuseRoute(
    next: ActivatedRouteSnapshot,
    current: ActivatedRouteSnapshot
  ): boolean {
    if (!super.shouldReuseRoute(next, current)) return false;
    const route = next.routeConfig;
    const query = next.queryParamMap;
    const before = current.queryParamMap;
    const sameId = next.paramMap.get('id') === current.paramMap.get('id');
    if (route?.canDeactivate?.includes(unsavedChangesGuard)) return sameId;
    if (!route?.data?.['playerLink']) return true;
    const changed = [...new Set([...query.keys, ...before.keys])].filter(
      (key) => query.get(key) !== before.get(key)
    );
    return (
      sameId &&
      !changed.some(
        (key) =>
          key === 'version' ||
          isPresetKey(key) ||
          // Closing a replay, a sweep or a sign-in continuation only removes its own parameters.
          (query.has(key) && ['run', 'step', 'metric', 'sweep', 'experiment', 'fork'].includes(key))
      )
    );
  }
}
