import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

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
});
