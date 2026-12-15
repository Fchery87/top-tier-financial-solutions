import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from 'sonner';
import { TeamInvitePanel } from '@/components/workspace/team/TeamInvitePanel';

const fetchMock = vi.fn();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('TeamInvitePanel', () => {
  it('offers only the staff and admin roles', async () => {
    fetchMock.mockResolvedValue(json({ invites: [] }));
    render(<TeamInvitePanel />);
    const options = Array.from((screen.getByLabelText('Role') as HTMLSelectElement).options).map((option) => option.value);
    expect(options).toEqual(['staff', 'admin']);
  });

  it('creates an invite and shows the one-time link', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => init?.method === 'POST'
      ? json({ invite_id: 'ti-1', email: 'new@example.com', role: 'admin', expires_at: '2026-12-21T00:00:00.000Z', invite_url: 'https://crm.example.com/invite/team#tok', email_sent: true }, 201)
      : json({ invites: [] }));
    render(<TeamInvitePanel />);
    await userEvent.type(screen.getByLabelText('Email'), 'new@example.com');
    await userEvent.selectOptions(screen.getByLabelText('Role'), 'admin');
    await userEvent.click(screen.getByRole('button', { name: 'Send invite' }));

    expect(await screen.findByLabelText('Invite link (shown once)')).toHaveValue('https://crm.example.com/invite/team#tok');
    expect(fetchMock).toHaveBeenCalledWith('/api/workspace/team/invite', expect.objectContaining({ method: 'POST', body: JSON.stringify({ email: 'new@example.com', role: 'admin', send_email: true }) }));
  });

  it('shows the server refusal', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => init?.method === 'POST'
      ? json({ error: 'An account already uses this email. Change its role from the team list instead.', code: 'EMAIL_ALREADY_REGISTERED' }, 409)
      : json({ invites: [] }));
    render(<TeamInvitePanel />);
    await userEvent.type(screen.getByLabelText('Email'), 'taken@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Send invite' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already uses this email');
  });

  it('lists open invites and revokes one', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => init?.method === 'DELETE'
      ? json({ revoked: true })
      : json({ invites: [{ id: 'ti-1', email: 'pending@example.com', role: 'staff', state: 'open', created_at: '2026-12-14T00:00:00.000Z', expires_at: '2026-12-21T00:00:00.000Z' }] }));
    render(<TeamInvitePanel />);
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke invite for pending@example.com' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/workspace/team/invite/ti-1', { method: 'DELETE' }));
  });

  const created = (inviteId: string, url: string) => json({ invite_id: inviteId, email: 'new@example.com', role: 'staff', expires_at: '2026-12-21T00:00:00.000Z', invite_url: url, email_sent: false }, 201);
  const open = (id: string, email: string) => ({ id, email, role: 'staff', state: 'open', created_at: '2026-12-14T00:00:00.000Z', expires_at: '2026-12-21T00:00:00.000Z' });

  it('keeps the shown link when a later issuance fails, and toasts the refusal', async () => {
    let posts = 0;
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return json({ invites: [] });
      return ++posts === 1 ? created('ti-1', 'https://crm.example.com/invite/team#first') : json({ error: 'An account already uses this email.' }, 409);
    });
    render(<TeamInvitePanel />);
    await userEvent.type(screen.getByLabelText('Email'), 'new@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Send invite' }));
    expect(await screen.findByLabelText('Invite link (shown once)')).toHaveValue('https://crm.example.com/invite/team#first');

    await userEvent.type(screen.getByLabelText('Email'), 'taken@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Send invite' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already uses this email');
    expect(toast.error).toHaveBeenCalledWith('An account already uses this email.');
    expect(screen.getByLabelText('Invite link (shown once)')).toHaveValue('https://crm.example.com/invite/team#first');
  });

  it('toasts a network failure while issuing', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') throw new TypeError('offline');
      return json({ invites: [] });
    });
    render(<TeamInvitePanel />);
    await userEvent.type(screen.getByLabelText('Email'), 'new@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Send invite' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Network error');
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('Network error'));
  });

  it('removes the shown link once its invite is revoked, but not when another invite is revoked', async () => {
    let list = [open('ti-1', 'new@example.com'), open('ti-2', 'other@example.com')];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return created('ti-1', 'https://crm.example.com/invite/team#first');
      if (init?.method === 'DELETE') {
        list = list.filter((invite) => !url.endsWith(invite.id));
        return json({ revoked: true });
      }
      return json({ invites: list });
    });
    render(<TeamInvitePanel />);
    await userEvent.type(screen.getByLabelText('Email'), 'new@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Send invite' }));
    await screen.findByLabelText('Invite link (shown once)');

    await userEvent.click(await screen.findByRole('button', { name: 'Revoke invite for other@example.com' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Revoke invite for other@example.com' })).not.toBeInTheDocument());
    expect(screen.getByLabelText('Invite link (shown once)')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Revoke invite for new@example.com' }));
    await waitFor(() => expect(screen.queryByLabelText('Invite link (shown once)')).not.toBeInTheDocument());
  });

  it('ignores a stale list response that arrives after a newer one', async () => {
    const stale: { resolve: (response: Response) => void } = { resolve: () => undefined };
    let lists = 0;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return Promise.resolve(json({ revoked: true }));
      lists += 1;
      if (lists === 1) return Promise.resolve(json({ invites: [open('ti-1', 'a@example.com'), open('ti-2', 'b@example.com')] }));
      if (lists === 2) return new Promise<Response>((resolve) => { stale.resolve = resolve; });
      return Promise.resolve(json({ invites: [] }));
    });
    render(<TeamInvitePanel />);
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke invite for b@example.com' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke invite for a@example.com' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Revoke invite/ })).not.toBeInTheDocument());

    stale.resolve(json({ invites: [open('ti-1', 'a@example.com')] }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole('button', { name: /Revoke invite/ })).not.toBeInTheDocument();
  });
});
