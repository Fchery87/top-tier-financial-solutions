import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BillingTab } from '@/components/workspace/client-detail/BillingTab';
import type { ClientBillingView } from '@/lib/client-billing';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

type Engagement = ClientBillingView['engagements'][number];
type Invoice = ClientBillingView['invoices'][number];

const gateCheck = (key: string, label: string, source: 'derived' | 'attested', passed: boolean) => ({
  key, label, source, passed, checked_at: null, notes: null,
}) as Engagement['gate']['checks'][number];

const engagement = (overrides: Partial<Engagement> = {}): Engagement => ({
  id: 'engagement-1',
  service_type: 'credit_restoration',
  status: 'active',
  lifecycle_stage: 'active_dispute_cycle',
  opened_at: '2026-01-01T00:00:00.000Z',
  sales_channel: null,
  service_period_ends_at: null,
  results_achieved_at: null,
  results_verification_report_id: null,
  results_verification_report_date: null,
  results_verified_at: null,
  gate: {
    checks: [
      gateCheck('fee_terms_disclosed', 'Fee terms disclosed', 'derived', true),
      gateCheck('onboarding_review_complete', 'Onboarding review complete', 'attested', false),
    ],
    is_ready_for_first_work: false,
  },
  payable: false,
  blockers: [{
    kind: 'sales_channel_unknown',
    message: 'Record how this sale was made (telemarketing, online or in person) before invoicing.',
  }],
  ...overrides,
});

const invoice = (overrides: Partial<Invoice> = {}): Invoice => ({
  id: 'invoice-1',
  invoice_number: 'INV-2603-ABCDEF0123',
  service_engagement_id: 'engagement-1',
  services_rendered_event_id: null,
  dispute_round: 1,
  late_removals: false,
  amount_cents: 50000,
  description: null,
  due_date: null,
  created_at: '2026-03-01T00:00:00.000Z',
  paid_cents: 0,
  refunded_cents: 0,
  net_paid_cents: 0,
  balance_cents: 50000,
  status: 'pending',
  payable: false,
  payment_blockers: ['Every deletion on this invoice must be verified by staff before it can be charged.'],
  ...overrides,
});

const baseView: ClientBillingView = {
  client_id: 'client-1',
  engagements: [engagement()],
  services_rendered: [],
  invoices: [invoice()],
  ledger: [],
  credit_reports: [],
};

function mockBillingFetch(view: ClientBillingView = baseView) {
  return vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/payments')) {
      return {
        ok: true,
        json: async () => ({ enabled: false, achAvailable: false, authorizations: [], invoices: [], returnReasons: [] }),
      };
    }
    if (url.endsWith('/billing')) {
      return { ok: true, json: async () => view };
    }
    return { ok: true, json: async () => ({ items: [], charges: [], invoices: [], terms: null }) };
  });
}

describe('BillingTab (unified pay-per-deletion + Credit Audit + bank payments)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows no legacy fee plan card or fee plan picker', async () => {
    vi.stubGlobal('fetch', mockBillingFetch());

    render(<BillingTab clientId="client-1" />);

    await screen.findByText('Record how this sale was made (telemarketing, online or in person) before invoicing.');
    expect(screen.queryByText(/fee plan/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /save fee plan/i })).not.toBeInTheDocument();
  });

  it('bills a credit_restoration engagement only through its per-deletion panels, never a single-amount invoice', async () => {
    const fetchMock = mockBillingFetch();
    vi.stubGlobal('fetch', fetchMock);

    render(<BillingTab clientId="client-1" />);

    await screen.findByText('Record how this sale was made (telemarketing, online or in person) before invoicing.');
    expect(screen.queryByRole('button', { name: 'Create invoice' })).not.toBeInTheDocument();
    // The per-deletion panels load for every restoration engagement, with no fee model to switch them off.
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/workspace/clients/client-1/deletion-charges', undefined));
    expect(fetchMock).toHaveBeenCalledWith('/api/workspace/clients/client-1/payments');
  });

  it('offers a gated Create invoice for a credit audit engagement', async () => {
    vi.stubGlobal('fetch', mockBillingFetch({ ...baseView, engagements: [engagement({ id: 'audit-1', service_type: 'credit_audit' })], invoices: [] }));

    render(<BillingTab clientId="client-1" />);

    expect(await screen.findByRole('button', { name: 'Create invoice' })).toBeDisabled();
  });

  it('creates a credit audit invoice without a staff-entered amount (the server prices it from locked fee terms)', async () => {
    const fetchMock = mockBillingFetch({
      ...baseView,
      engagements: [engagement({ id: 'audit-1', service_type: 'credit_audit', payable: true, blockers: [] })],
      services_rendered: [{
        id: 'event-1', service_engagement_id: 'audit-1', event_type: 'credit_audit_delivered',
        occurred_at: '2026-03-01T00:00:00.000Z', notes: null, invoice_id: null,
      }] as ClientBillingView['services_rendered'],
      invoices: [],
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<BillingTab clientId="client-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Create invoice' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByLabelText(/Amount/)).not.toBeInTheDocument();
    expect(within(dialog).getByText(/locked price in this client's fee terms/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Create invoice' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/workspace/billing', expect.objectContaining({ method: 'POST' })));
    const post = fetchMock.mock.calls.find(([url, init]) => url === '/api/workspace/billing' && (init as RequestInit | undefined)?.method === 'POST');
    const body = JSON.parse(String((post?.[1] as RequestInit).body));
    expect(body).toMatchObject({ type: 'invoice', clientId: 'client-1', serviceEngagementId: 'audit-1', servicesRenderedEventId: 'event-1' });
    expect(body).not.toHaveProperty('amount');
  });

  it('gates Record payment per invoice and shows that invoice\'s blockers', async () => {
    vi.stubGlobal('fetch', mockBillingFetch({
      ...baseView,
      invoices: [
        invoice(),
        invoice({ id: 'invoice-2', invoice_number: 'INV-2603-READY000001', payable: true, payment_blockers: [] }),
      ],
    }));

    render(<BillingTab clientId="client-1" />);

    const buttons = await screen.findAllByRole('button', { name: 'Record payment' });
    expect(buttons[0]).toBeDisabled();
    expect(buttons[1]).toBeEnabled();
    expect(screen.getByText('Every deletion on this invoice must be verified by staff before it can be charged.')).toBeInTheDocument();
  });

  it('lists each invoice once: drafts stay in the round invoices panel, not the payments ledger', async () => {
    vi.stubGlobal('fetch', mockBillingFetch({ ...baseView, invoices: [invoice({ status: 'draft', invoice_number: 'INV-DRAFT-ONLY' })] }));

    render(<BillingTab clientId="client-1" />);

    await screen.findByText('Record how this sale was made (telemarketing, online or in person) before invoicing.');
    expect(screen.queryByText('INV-DRAFT-ONLY')).not.toBeInTheDocument();
  });

  it('links to the onboarding checklist on Overview instead of listing gate checks', async () => {
    vi.stubGlobal('fetch', mockBillingFetch());

    render(<BillingTab clientId="client-1" />);

    const link = await screen.findByRole('link', { name: 'See onboarding checklist on Overview' });
    expect(link).toHaveAttribute('href', '/workspace/clients/client-1/overview');
    expect(screen.queryByText('Compliance gate')).not.toBeInTheDocument();
    expect(screen.queryByText('Fee terms disclosed')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Attest|Revoke/ })).not.toBeInTheDocument();
  });
});
