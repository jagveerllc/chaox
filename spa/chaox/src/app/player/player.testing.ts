/**
 * Test double for the player page: plays the page's side of C9 for an `<iframe>` in a test's DOM. Not
 * imported by application code.
 */
export class FakePlayerPage {
  /** What the host posted to the page, in order. */
  readonly posted: Record<string, unknown>[] = [];
  /** The objects transferred with each posted message, in the same order. */
  readonly transferred: Transferable[][] = [];

  constructor(readonly frame: HTMLIFrameElement) {
    const view = frame.contentWindow;
    if (!view) throw new Error('The player iframe is not in the document.');
    Object.defineProperty(view, 'postMessage', {
      configurable: true,
      value: (
        message: Record<string, unknown>,
        _target?: string,
        transfer: Transferable[] = []
      ) => {
        this.posted.push(message);
        this.transferred.push(transfer);
      },
    });
  }

  /** A message from the page, as the browser delivers it to the host's window. */
  say(message: Record<string, unknown>): void {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { chaox: 1, ...message },
        source: this.frame.contentWindow,
      })
    );
  }

  ready(): void {
    this.say({
      type: 'ready',
      version: '0.3.0',
      runtime: { chaox: '0.3.0', pyodide: '314.0.8', python: '3.14.2' },
    });
  }

  status(status: string, fields: Record<string, unknown> = {}): void {
    this.say({ type: 'status', status, step: 0, t: 0, ...fields });
  }

  info(fields: Record<string, unknown> = {}): void {
    this.say({
      type: 'info',
      params: [],
      settings: { steps: 100, dt: 0.1 },
      seed: 1,
      channels: { order: [], items: {} },
      ...fields,
    });
  }

  /** The messages of one type the host posted. */
  sent(type: string): Record<string, unknown>[] {
    return this.posted.filter((message) => message['type'] === type);
  }

  last(type: string): Record<string, unknown> | undefined {
    return this.sent(type).at(-1);
  }
}

/** The fake pages of every player iframe under `root`. */
export function fakePlayerPages(root: HTMLElement): FakePlayerPage[] {
  return Array.from(
    root.querySelectorAll<HTMLIFrameElement>('iframe[data-testid="player-frame"]')
  ).map((frame) => new FakePlayerPage(frame));
}
