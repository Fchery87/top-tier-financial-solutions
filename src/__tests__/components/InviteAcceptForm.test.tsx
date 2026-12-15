import { StrictMode } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pushMock = vi.hoisted(() => vi.fn());
const signInEmailMock = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: pushMock, refresh: vi.fn() }) }));
vi.mock('@/lib/auth-client', () => ({ signIn: { email: signInEmailMock } }));
vi.mock('@/lib/post-sign-in-landing', () => ({ resolvePostSignInLanding: async () => '/portal' }));

import { InviteAcceptForm } from '@/app/(auth)/invite/InviteAcceptForm';

const token = 'Z'.repeat(43);
const fetchMock = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', fetchMock);
  window.history.replaceState(null, '', `/invite/portal#${token}`);
});
afterEach(() => vi.unstubAllGlobals());

describe('InviteAcceptForm', () => {
  it('takes the token from the URL fragment, then clears it from the address bar', async () => {
    render(<InviteAcceptForm kind="portal" />);
    await waitFor(() => expect(window.location.hash).toBe(''));
    expect(screen.getByLabelText('Password')).toBeInTheDocument();
  });

  it('shows a clear message when there is no token', async () => {
    window.history.replaceState(null, '', '/invite/portal');
    render(<InviteAcceptForm kind="portal" />);
    expect(await screen.findByText(/link is incomplete/i)).toBeInTheDocument();
  });

  it('refuses mismatched passwords before calling the server', async () => {
    render(<InviteAcceptForm kind="portal" />);
    await userEvent.type(screen.getByLabelText('Password'), 'a-strong-password');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'a-different-password');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Passwords do not match');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts the portal invite, signs in with the new password and opens the portal', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ success: true, email: 'pat@example.com', redirect_to: '/portal' }), { status: 200 }));
    signInEmailMock.mockResolvedValue({ data: {}, error: null });
    render(<InviteAcceptForm kind="portal" />);
    await userEvent.type(screen.getByLabelText('Password'), 'a-strong-password');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'a-strong-password');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/portal'));
    expect(fetchMock).toHaveBeenCalledWith('/api/portal/invite/accept', expect.objectContaining({ method: 'POST', body: JSON.stringify({ token, password: 'a-strong-password' }) }));
    expect(signInEmailMock).toHaveBeenCalledWith({ email: 'pat@example.com', password: 'a-strong-password' });
  });

  it('asks a team invitee for a name and posts to the team endpoint', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'This invite link was already used. Sign in instead.', code: 'INVITE_USED' }), { status: 409 }));
    render(<InviteAcceptForm kind="team" />);
    await userEvent.type(screen.getByLabelText('Full name'), 'New Member');
    await userEvent.type(screen.getByLabelText('Password'), 'a-strong-password');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'a-strong-password');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('already used');
    expect(fetchMock).toHaveBeenCalledWith('/api/public/team-invite/accept', expect.objectContaining({ body: JSON.stringify({ token, name: 'New Member', password: 'a-strong-password' }) }));
    expect(signInEmailMock).not.toHaveBeenCalled();
  });

  it('keeps the token when React replays the effect (StrictMode)', async () => {
    render(<StrictMode><InviteAcceptForm kind="portal" /></StrictMode>);
    await waitFor(() => expect(window.location.hash).toBe(''));
    expect(screen.getByLabelText('Password')).toBeInTheDocument();
    expect(screen.queryByText(/link is incomplete/i)).not.toBeInTheDocument();
  });

  it('wraps the form in a main-content target for the skip link', () => {
    render(<InviteAcceptForm kind="portal" />);
    expect(document.getElementById('main-content')?.tagName).toBe('MAIN');
  });

  async function submitPortal() {
    await userEvent.type(screen.getByLabelText('Password'), 'a-strong-password');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'a-strong-password');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
  }

  it.each([
    ['sign-in is refused', () => signInEmailMock.mockResolvedValue({ data: null, error: { message: 'no' } })],
    ['sign-in throws', () => signInEmailMock.mockRejectedValue(new Error('network'))],
  ])('says the account was created, not to retry, when %s after the invite was accepted', async (_label, arrange) => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ success: true, email: 'pat@example.com' }), { status: 200 }));
    arrange();
    render(<InviteAcceptForm kind="portal" />);
    await submitPortal();

    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('Your account was created');
    expect(within(status).getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/sign-in');
    expect(screen.queryByRole('button', { name: 'Create account' })).not.toBeInTheDocument();
    expect(screen.queryByText(/try again/i)).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still invites a retry when the redemption request itself fails on the network', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    render(<InviteAcceptForm kind="portal" />);
    await submitPortal();
    expect(await screen.findByRole('alert')).toHaveTextContent('try again');
  });
});
