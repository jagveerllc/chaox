import { afterEach, describe, expect, it, vi } from 'vitest';
import { AbortError } from '../../src';
import { notify, untilAborted } from '../../src/errors';

describe('untilAborted', () => {
  it('settles like the promise while the signal stays quiet', async () => {
    const controller = new AbortController();
    await expect(untilAborted(Promise.resolve(3), controller.signal)).resolves.toBe(3);
    await expect(untilAborted(Promise.reject(new Error('no')), controller.signal)).rejects.toThrow('no');
    await expect(untilAborted(Promise.resolve(1), undefined)).resolves.toBe(1);
  });

  it('rejects with AbortError when the signal aborts, even if the promise never settles', async () => {
    const controller = new AbortController();
    const forever = new Promise<never>(() => undefined);
    const pending = untilAborted(forever, controller.signal);
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(AbortError);
    const already = new AbortController();
    already.abort();
    await expect(untilAborted(forever, already.signal)).rejects.toBeInstanceOf(AbortError);
  });
});

describe('notify', () => {
  afterEach(() => vi.restoreAllMocks());

  it('calls every listener and logs one that throws instead of letting it escape', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const seen: number[] = [];
    const listeners = new Set<(v: number) => void>([
      (v) => seen.push(v),
      () => {
        throw new Error('listener bug');
      },
      (v) => seen.push(v * 10),
    ]);
    expect(() => notify(listeners, 2, 'state')).not.toThrow();
    expect(seen).toEqual([2, 20]);
    expect(errors).toHaveBeenCalledWith("@chaox/player: a 'state' listener threw", expect.any(Error));
  });
});
