import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { AuthService } from '@jagveerllc/platform/auth';
import { StubAuthProvider } from '@jagveerllc/platform/testing';
import type { ClassInvitation } from '@/api/types';
import { answered, provideTestChaox, testWorkspace } from '@/core/testing';
import { invitation } from './classes.testing';
import { invitationRoutes } from './invitation.routes';

const personal = testWorkspace({ id: 'ws-2', slug: 'sue', name: 'Sue', kind: 'Personal' });

async function open(it: Partial<ClassInvitation> | null, signedIn = true) {
  const auth = new StubAuthProvider();
  TestBed.configureTestingModule({
    providers: [
      provideTestChaox({
        auth: signedIn ? auth.signIn() : auth,
        workspaces: signedIn ? [testWorkspace(), personal] : null,
      }),
      provideRouter([
        { path: 'class', children: invitationRoutes },
        { path: '**', children: [] },
      ]),
    ],
  });
  const harness = await RouterTestingHarness.create('/class#class-1.sig');
  const http = TestBed.inject(HttpTestingController);
  const element = harness.routeNativeElement!;
  const settle = async () => {
    await answered();
    harness.detectChanges();
  };
  await settle();
  const request = http.expectOne('/api/class');
  expect(request.request.headers.get('X-Chaox-Link')).toBe('class-1.sig');
  if (it) request.flush(invitation(it));
  else request.flush({}, { status: 404, statusText: 'Not Found' });
  await settle();
  const button = (testId: string) =>
    element.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  return { http, element, settle, button };
}

describe('InvitationPage', () => {
  it('shows what is handed out, and signs in to take it', async () => {
    const { element } = await open({}, false);
    expect(element.querySelector('h1')?.textContent).toBe('Orbits');
    expect(element.textContent).toContain('Physics 101');
    // The Privacy Policy of a deployment says the same.
    expect(element.textContent?.replace(/\s+/g, ' ')).toContain(
      'The people who can edit the original can see your copy, when you took and last saved it, and the comments on it, ' +
        'with your name, picture and handle, until you leave the class or delete the copy.'
    );
    const login = vi.spyOn(TestBed.inject(AuthService), 'login').mockResolvedValue(undefined);
    element.querySelector<HTMLButtonElement>('button')!.click();
    expect(login).toHaveBeenCalledWith('/class#class-1.sig');
  });

  it('takes a copy and opens it in the Personal workspace', async () => {
    const { http, button } = await open({ room: true });
    button('take-copy')!.click();
    const take = http.expectOne({ method: 'POST', url: '/api/class/copy' });
    expect(take.request.headers.get('X-Chaox-Link')).toBe('class-1.sig');
    take.flush({ copyId: 'copy-1' });
    await vi.waitFor(() => expect(TestBed.inject(Router).url).toBe('/w/sue/simulations/copy-1'));
  });

  it('leads back to the copy that someone has, also when the class is closed', async () => {
    const { button } = await open({ room: true, copyId: 'copy-1', closed: true });
    expect(button('take-copy')).toBeNull();
    button('open-your-copy')!.click();
    await vi.waitFor(() => expect(TestBed.inject(Router).url).toBe('/w/sue/simulations/copy-1'));
  });

  it('says that there is no room before anyone presses the button', async () => {
    const { element, settle, button } = await open({ room: false });
    await settle();
    expect(button('take-copy')).toBeNull();
    const links = element.querySelectorAll<HTMLAnchorElement>('[data-testid="no-room"] a');
    expect(links[0].getAttribute('href')).toBe('/w/sue/simulations');
  });

  it('says that a class is closed or gone', async () => {
    const closed = await open({ closed: true, room: true });
    expect(closed.button('class-closed')).not.toBeNull();
    expect(closed.button('take-copy')).toBeNull();
    TestBed.resetTestingModule();
    const gone = await open(null);
    expect(gone.element.querySelector('h1')?.textContent).toBe("This link doesn't work");
  });
});
