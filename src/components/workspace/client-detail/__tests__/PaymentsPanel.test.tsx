import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PaymentsPanel } from '../PaymentsPanel';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const state = (overrides: Record<string, unknown> = {}) => ({
  enabled: true, achAvailable: false, holdDays: 10,
  returnReasons: [
    { code: 'DRAFT_NSF', label: 'Insufficient funds', channel: 'demand_draft' },
    { code: 'R01', label: 'ACH insufficient funds', channel: 'ach' },
  ],
  authorizations: [{ id: 'a1', engagementId: 'e1', last4: '6789', accountType: 'checking', status: 'active', signedAt: '2027-03-01T00:00:00.000Z', revokedAt: null, revokedReason: null }],
  invoices: [{
    invoiceId: 'inv-1', invoiceNumber: 'INV-1', status: 'pending', amountCents: 30000, balanceCents: 25000, issuedAt: '2027-03-01T00:00:00.000Z', attempts: [],
    collect: { demand_draft: { ok: true, holdUntil: '2027-03-11T00:00:00.000Z', amountCents: 25000 }, ach: { ok: false, code: 'ACH_NOT_AVAILABLE', reason: 'ACH is not available' } },
  }],
  ...overrides,
});

const attempt = (status: string, printFileOpened = false) => ({ id: 'att-1', method: 'demand_draft', status, amountCents: 25000, attemptNumber: 1, holdUntil: '2027-03-11T00:00:00.000Z', initiatedAt: '2027-03-12T00:00:00.000Z', returnCode: null, printFileOpened });
const withAttempt = (status: string, overrides: Record<string, unknown> = {}, printFileOpened = false) => {
  const s = state(overrides);
  (s.invoices[0] as { attempts: unknown[] }).attempts = [attempt(status, printFileOpened)];
  return s;
};

describe('PaymentsPanel', () => {
  const fetchMock = vi.fn();
  beforeEach(() => { vi.stubGlobal('fetch', fetchMock); fetchMock.mockReset(); });
  afterEach(() => vi.unstubAllGlobals());

  it('says collection is off and shows no actions', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => state({ enabled: false }) });
    render(<PaymentsPanel clientId="c1" />);
    expect(await screen.findByText(/Bank collection is turned off/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Collect/i })).toBeNull();
  });

  it('shows an error when the overview cannot load', async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ error: 'Nope' }) });
    render(<PaymentsPanel clientId="c1" />);
    expect(await screen.findByText(/Could not load payments/i)).toBeInTheDocument();
  });

  it('masks the account and disables refused methods, showing why', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => state() });
    render(<PaymentsPanel clientId="c1" />);
    expect(await screen.findByText(/••••6789/)).toBeInTheDocument();
    const ach = screen.getByRole('button', { name: /Collect by ACH/i });
    expect(ach).toBeDisabled();
    expect(screen.getByText(/ACH is not available yet\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Collect by demand draft/i })).toBeEnabled();
    expect(screen.getByText('$250.00')).toBeInTheDocument();
  });

  it('disables a refused demand draft with its reason and shows n/a for a null balance', async () => {
    const s = state();
    const inv = s.invoices[0] as Record<string, unknown>;
    inv.balanceCents = null;
    inv.collect = { demand_draft: { ok: false, code: 'NO_AUTH', reason: 'No active authorization' }, ach: { ok: false, code: 'X', reason: 'Nope' } };
    fetchMock.mockResolvedValue({ ok: true, json: async () => s });
    render(<PaymentsPanel clientId="c1" />);
    const button = await screen.findByRole('button', { name: /Collect by demand draft/i });
    expect(button).toBeDisabled();
    expect(screen.getByText('No active authorization')).toBeInTheDocument();
    expect(button).toHaveAttribute('aria-describedby');
    expect(screen.getByText('Collectable balance').nextElementSibling).toHaveTextContent('n/a');
  });

  it('sends a collect request only after the confirmation names the preview amount', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => state() });
    render(<PaymentsPanel clientId="c1" />);
    await userEvent.click(await screen.findByRole('button', { name: /Collect by demand draft/i }));
    expect(await screen.findByText(/Collect \$250\.00 by demand draft for invoice INV-1/)).toBeInTheDocument();
    expect(screen.queryByText(/\$300\.00 by/)).toBeNull();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    fetchMock.mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({ attempt_id: 'att-1' }) });
    await userEvent.click(screen.getByRole('button', { name: /^Confirm/i }));
    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
      expect(post?.[0]).toBe('/api/workspace/clients/c1/payments/collect');
      expect(JSON.parse(post![1].body)).toEqual({ invoiceId: 'inv-1', method: 'demand_draft', expectedAmountCents: 25000 });
    });
  });

  it('does not send two collect requests on a double click', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => state() });
    render(<PaymentsPanel clientId="c1" />);
    await userEvent.click(await screen.findByRole('button', { name: /Collect by demand draft/i }));
    let release: (v: unknown) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const confirm = await screen.findByRole('button', { name: /^Confirm/i });
    await userEvent.dblClick(confirm);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    release({ ok: true, status: 201, json: async () => ({}) });
  });

  it('shows the server error when a collect fails', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => state() });
    render(<PaymentsPanel clientId="c1" />);
    await userEvent.click(await screen.findByRole('button', { name: /Collect by demand draft/i }));
    fetchMock.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'Already collecting' }) });
    await userEvent.click(await screen.findByRole('button', { name: /^Confirm/i }));
    expect(await screen.findByText('Already collecting')).toBeInTheDocument();
  });

  it('offers settle and return only on a deposited attempt', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => withAttempt('submitted') });
    render(<PaymentsPanel clientId="c1" />);
    expect(await screen.findByRole('button', { name: /Mark settled/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Record return/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Open print file/i })).toBeNull();
  });

  it('offers print, deposit and cancel on a pending attempt', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => withAttempt('pending') });
    render(<PaymentsPanel clientId="c1" />);
    expect(await screen.findByRole('button', { name: /Open print file/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Mark deposited/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Cancel/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Mark settled/i })).toBeNull();
  });

  it('opens the print file in a new tab after the draft route succeeds', async () => {
    const open = vi.fn();
    vi.stubGlobal('open', open);
    fetchMock.mockResolvedValue({ ok: true, json: async () => withAttempt('pending') });
    render(<PaymentsPanel clientId="c1" />);
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    await userEvent.click(await screen.findByRole('button', { name: /Open print file/i }));
    await waitFor(() => expect(open).toHaveBeenCalledWith('/api/workspace/clients/c1/payments/attempts/att-1/draft', '_blank', 'noopener'));
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(post?.[0]).toBe('/api/workspace/clients/c1/payments/attempts/att-1/draft');
  });

  it('marks an attempt deposited', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => withAttempt('pending') });
    render(<PaymentsPanel clientId="c1" />);
    await userEvent.click(await screen.findByRole('button', { name: /Mark deposited/i }));
    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
      expect(post?.[0]).toBe('/api/workspace/clients/c1/payments/attempts/att-1');
      expect(JSON.parse(post![1].body)).toEqual({ action: 'mark_deposited' });
    });
  });

  it('records a return with a code filtered to the attempt method', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => withAttempt('submitted') });
    render(<PaymentsPanel clientId="c1" />);
    await userEvent.click(await screen.findByRole('button', { name: /Record return/i }));
    expect(screen.queryByRole('option', { name: /ACH insufficient funds/ })).toBeNull();
    await userEvent.selectOptions(await screen.findByRole('combobox'), 'DRAFT_NSF');
    await userEvent.click(screen.getByRole('button', { name: /^Confirm/i }));
    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
      expect(JSON.parse(post![1].body)).toEqual({ action: 'mark_returned', returnCode: 'DRAFT_NSF' });
    });
  });

  it('revokes an authorization with a reason', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => state() });
    render(<PaymentsPanel clientId="c1" />);
    await userEvent.click(await screen.findByRole('button', { name: /^Revoke/i }));
    await userEvent.type(await screen.findByRole('textbox'), 'Client asked');
    await userEvent.click(screen.getByRole('button', { name: /^Confirm/i }));
    await waitFor(() => {
      const del = fetchMock.mock.calls.find(([, init]) => init?.method === 'DELETE');
      expect(del?.[0]).toBe('/api/workspace/clients/c1/payments/authorizations/a1');
      expect(JSON.parse(del![1].body)).toEqual({ reason: 'Client asked' });
    });
  });

  it('keeps attempts and their outcome buttons visible when collection is turned off, without Collect buttons', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => withAttempt('submitted', { enabled: false }) });
    render(<PaymentsPanel clientId="c1" />);
    expect(await screen.findByRole('button', { name: /Mark settled/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Record return/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Collect by/i })).toBeNull();
    expect(screen.getByText(/Bank collection is turned off/i)).toBeInTheDocument();
  });

  it('cancels an unprinted attempt with just a reason', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => withAttempt('pending') });
    render(<PaymentsPanel clientId="c1" />);
    await userEvent.click(await screen.findByRole('button', { name: /^Cancel attempt/i }));
    expect(screen.queryByRole('checkbox')).toBeNull();
    await userEvent.type(await screen.findByRole('textbox'), 'Not deposited');
    await userEvent.click(screen.getByRole('button', { name: /^Confirm/i }));
    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
      expect(JSON.parse(post![1].body)).toEqual({ action: 'cancel', reason: 'Not deposited' });
    });
  });

  it('requires confirming the paper draft was destroyed before cancelling a printed attempt', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => withAttempt('pending', {}, true) });
    render(<PaymentsPanel clientId="c1" />);
    await userEvent.click(await screen.findByRole('button', { name: /^Cancel attempt/i }));
    await userEvent.type(await screen.findByRole('textbox'), 'Not deposited');
    const confirm = screen.getByRole('button', { name: /^Confirm/i });
    expect(confirm).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: /The printed draft was destroyed or never printed/i }));
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
      expect(JSON.parse(post![1].body)).toEqual({ action: 'cancel', reason: 'Not deposited', paperDestroyed: true });
    });
  });
});
