import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from 'sonner';
import { AgreementsTab } from '@/components/workspace/client-detail/AgreementsTab';

const fetchMock = vi.fn();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const baseData = {
  archived: false,
  agreements: [
    { id: 'a-1', status: 'signed', template_name: 'CROA Service Agreement', template_version: '2.0', sent_at: '2026-12-01T15:00:00.000Z', signed_at: '2026-12-02T15:00:00.000Z', cancellation_deadline: '2099-12-05T15:00:00.000Z', cancellation_window: 'open', cancelled_at: null, expires_at: null, created_at: '2026-12-01T15:00:00.000Z' },
    { id: 'a-0', status: 'cancelled', template_name: 'CROA Service Agreement', template_version: '1.0', sent_at: '2026-11-01T15:00:00.000Z', signed_at: '2026-11-02T15:00:00.000Z', cancellation_deadline: '2026-11-05T15:00:00.000Z', cancellation_window: 'not_applicable', cancelled_at: '2026-11-03T15:00:00.000Z', expires_at: null, created_at: '2026-11-01T15:00:00.000Z' },
  ],
  templates: [{ id: 't-1', name: 'CROA Service Agreement', version: '2.0' }],
  engagements: [{ id: 'e-1', service_type: 'credit_restoration', fee_terms: 'draft', fee_terms_agreement_id: null }],
};
const noAccess = { linked: false, archived: false, invites: [] };

function routeFetch(overrides: { data?: unknown; access?: unknown; send?: Response; invite?: Response } = {}) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/agreements') && !init) return json(overrides.data ?? baseData);
    if (url.endsWith('/portal-invite') && !init) return json(overrides.access ?? noAccess);
    if (url === '/api/workspace/agreements') return overrides.send ?? json({ id: 'a-2' });
    if (url.endsWith('/portal-invite') && init?.method === 'POST') return overrides.invite ?? json({});
    if (url.endsWith('/portal-invite') && init?.method === 'DELETE') return json({ revoked: 1 });
    throw new Error(`unexpected ${url}`);
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('AgreementsTab', () => {
  it('lists agreements with status and the cancellation deadline', async () => {
    routeFetch();
    render(<AgreementsTab clientId="c-1" canSend canInvite />);
    expect(await screen.findByText(/Cancellation window open until/)).toBeInTheDocument();
    expect(screen.getByText('signed')).toBeInTheDocument();
    expect(screen.getByText('cancelled')).toBeInTheDocument();
  });

  it('sends an agreement from the selected template and engagement', async () => {
    routeFetch();
    render(<AgreementsTab clientId="c-1" canSend canInvite />);
    await userEvent.click(await screen.findByRole('button', { name: 'Send agreement' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/workspace/agreements', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ type: 'agreement', clientId: 'c-1', templateId: 't-1', serviceEngagementId: 'e-1' }),
    })));
  });

  it('explains a 409 FEE_TERMS_LOCKED_TO_OTHER_AGREEMENT and points to Revise prices on Billing', async () => {
    routeFetch({ send: json({ error: "This engagement's fee terms are locked to an earlier agreement.", code: 'FEE_TERMS_LOCKED_TO_OTHER_AGREEMENT' }, 409) });
    render(<AgreementsTab clientId="c-1" canSend canInvite />);
    await userEvent.click(await screen.findByRole('button', { name: 'Send agreement' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('locked to an earlier agreement');
    expect(alert).toHaveTextContent('Revise prices (new agreement)');
    expect(screen.getAllByRole('link', { name: 'Billing tab' })[0]).toHaveAttribute('href', '/workspace/clients/c-1/billing');
  });

  it('explains a 409 FEE_TERMS_REQUIRED and warns before sending when terms are missing', async () => {
    routeFetch({
      data: { ...baseData, engagements: [{ ...baseData.engagements[0], fee_terms: 'none' }] },
      send: json({ error: "Set this client's fee terms before sending the agreement", code: 'FEE_TERMS_REQUIRED' }, 409),
    });
    render(<AgreementsTab clientId="c-1" canSend canInvite />);
    expect(await screen.findByText(/no fee terms yet/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Send agreement' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Set this client's fee terms");
  });

  it('disables sending without agreements:write', async () => {
    routeFetch();
    render(<AgreementsTab clientId="c-1" canSend={false} canInvite />);
    expect(await screen.findByRole('button', { name: 'Send agreement' })).toBeDisabled();
  });

  it('invites the client to the portal and shows the one-time link to copy', async () => {
    routeFetch({ invite: json({ invite_id: 'inv-1', expires_at: '2026-12-21T00:00:00.000Z', invite_url: 'https://crm.example.com/invite/portal#tok', email_sent: true }, 201) });
    render(<AgreementsTab clientId="c-1" canSend canInvite />);
    await userEvent.click(await screen.findByRole('button', { name: 'Invite to Portal' }));
    expect(await screen.findByLabelText('Invite link (shown once)')).toHaveValue('https://crm.example.com/invite/portal#tok');
    expect(fetchMock).toHaveBeenCalledWith('/api/workspace/clients/c-1/portal-invite', expect.objectContaining({ method: 'POST', body: JSON.stringify({ send_email: true }) }));
  });

  it('offers Resend and Revoke while an invite is open', async () => {
    routeFetch({ access: { linked: false, archived: false, invites: [{ id: 'inv-1', state: 'open', created_at: '2026-12-14T00:00:00.000Z', expires_at: '2026-12-21T00:00:00.000Z', used_at: null, revoked_at: null }] } });
    render(<AgreementsTab clientId="c-1" canSend canInvite />);
    expect(await screen.findByRole('button', { name: 'Resend invite' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Revoke invite' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/workspace/clients/c-1/portal-invite', { method: 'DELETE' }));
  });

  it('shows an active account instead of invite actions once linked', async () => {
    routeFetch({ access: { linked: true, archived: false, invites: [] } });
    render(<AgreementsTab clientId="c-1" canSend canInvite />);
    expect(await screen.findByText('This client has a portal account.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Invite to Portal' })).not.toBeInTheDocument();
  });

  const openAccess = { linked: false, archived: false, invites: [{ id: 'inv-1', state: 'open', created_at: '2026-12-14T00:00:00.000Z', expires_at: '2026-12-21T00:00:00.000Z', used_at: null, revoked_at: null }] };

  it('toasts and keeps the inline error when sending is refused', async () => {
    routeFetch({ send: json({ error: 'Template is inactive.', code: 'X' }, 409) });
    render(<AgreementsTab clientId="c-1" canSend canInvite />);
    await userEvent.click(await screen.findByRole('button', { name: 'Send agreement' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Template is inactive.');
    expect(toast.error).toHaveBeenCalledWith('Template is inactive.');
  });

  it('toasts and keeps the inline error when the invite is refused', async () => {
    routeFetch({ invite: json({ error: 'This client already has a portal account.' }, 409) });
    render(<AgreementsTab clientId="c-1" canSend canInvite />);
    await userEvent.click(await screen.findByRole('button', { name: 'Invite to Portal' }));
    expect(await screen.findByText('This client already has a portal account.')).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith('This client already has a portal account.');
  });

  it('reports a revoke that is refused or fails on the network, and lets staff retry', async () => {
    routeFetch({ access: openAccess });
    render(<AgreementsTab clientId="c-1" canSend canInvite />);
    const revokeButton = await screen.findByRole('button', { name: 'Revoke invite' });
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') throw new TypeError('offline');
      return base(url, init);
    });
    await userEvent.click(revokeButton);
    expect(await screen.findByText(/Network error/)).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('Network error'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Revoke invite' })).toBeEnabled());

    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => init?.method === 'DELETE' ? json({}, 500) : base(url, init));
    await userEvent.click(screen.getByRole('button', { name: 'Revoke invite' }));
    expect(await screen.findByText('The invite could not be revoked. Try again.')).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith('The invite could not be revoked. Try again.');
  });

  it('links the no-template message to the agreement template manager', async () => {
    routeFetch({ data: { ...baseData, templates: [] } });
    render(<AgreementsTab clientId="c-1" canSend canInvite />);
    expect(await screen.findByRole('link', { name: 'Agreement templates' })).toHaveAttribute('href', '/workspace/agreements');
  });

  it('links COMPANY_DETAILS_REQUIRED refusal to /workspace/settings/company', async () => {
    routeFetch({ send: json({ error: 'Set your company address in Company Details before sending this agreement.', code: 'COMPANY_DETAILS_REQUIRED' }, 409) });
    render(<AgreementsTab clientId="c-1" canSend canInvite />);
    await userEvent.click(await screen.findByRole('button', { name: 'Send agreement' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/company address/i);
    expect(screen.getByRole('link', { name: /company details/i })).toHaveAttribute('href', '/workspace/settings/company');
  });

  it('links CLIENT_ADDRESS_REQUIRED refusal to the client Overview tab where address is edited', async () => {
    routeFetch({ send: json({ error: "Complete the client's mailing address before sending this agreement.", code: 'CLIENT_ADDRESS_REQUIRED' }, 409) });
    render(<AgreementsTab clientId="c-1" canSend canInvite />);
    await userEvent.click(await screen.findByRole('button', { name: 'Send agreement' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/mailing address/i);
    expect(screen.getByRole('link', { name: /overview tab/i })).toHaveAttribute('href', '/workspace/clients/c-1/overview');
  });

  it('links AGREEMENT_PLACEHOLDER_UNKNOWN refusal to /workspace/agreements', async () => {
    routeFetch({ send: json({ error: 'This agreement template has unsupported placeholders: {{client_dob}}.', code: 'AGREEMENT_PLACEHOLDER_UNKNOWN' }, 409) });
    render(<AgreementsTab clientId="c-1" canSend canInvite />);
    await userEvent.click(await screen.findByRole('button', { name: 'Send agreement' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/client_dob/);
    expect(screen.getByRole('link', { name: /agreement templates/i })).toHaveAttribute('href', '/workspace/agreements');
  });
});
