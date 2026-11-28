import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { DeletionChargesPanel } from '@/components/workspace/client-detail/billing/DeletionChargesPanel';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const base = { proofKind: 'report_absence', matchConfidence: 100, baselineReportId: 'r-1', proofReportId: 'r-2', proofDocumentName: null, reinsertionFlaggedAt: null, invoiceLineItemId: null, disputeRound: 1 };
const charges = [
  { ...base, id: 'c-1', bureau: 'experian', creditorName: 'Midland Credit', accountNumberMasked: '****1234', itemType: 'collection', amountCents: 15000, status: 'detected', matchSignals: { kind: 'gone', accountNumberCompared: '5555111122221234' } },
  { ...base, id: 'c-2', bureau: 'equifax', creditorName: 'LVNV Funding', accountNumberMasked: null, itemType: 'charge_off', amountCents: 20000, status: 'needs_review', matchConfidence: 50, matchSignals: { kind: 'uncertain', reason: 'possible_transfer' } },
];
const rejectedProof = { ...base, id: 'c-3', bureau: 'transunion', creditorName: 'Portfolio Recovery', accountNumberMasked: '****9', itemType: 'collection', amountCents: 9000, status: 'needs_review', matchSignals: { kind: 'gone', reviewReason: 'proof_report_rejected', proofReportRejected: true } };
const flagged = { ...base, id: 'c-4', bureau: 'experian', creditorName: 'Cavalry', accountNumberMasked: '****7', itemType: 'collection', amountCents: 12000, status: 'invoiced', reinsertionFlaggedAt: '2026-11-01T00:00:00.000Z', invoiceLineItemId: 'l-1' };

const respond = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));
const props = { clientId: 'client-1', engagementId: 'eng-1', onChanged: vi.fn() };

describe('DeletionChargesPanel', () => {
  beforeEach(() => {
    global.fetch = respond(200, { status: 'verified', draft_invoice_id: null }) as never;
    props.onChanged = vi.fn();
  });

  it('groups charges by status with the review count first', () => {
    render(<DeletionChargesPanel {...props} charges={charges as never} />);
    const tabs = screen.getAllByRole('tab').map((tab) => tab.textContent);
    expect(tabs[0]).toMatch(/Needs review \(1\)/);
    expect(screen.getByRole('tab', { name: /Detected \(1\)/ })).toBeInTheDocument();
  });

  it('shows the transfer warning and requires the acknowledgement before verifying', async () => {
    render(<DeletionChargesPanel {...props} charges={charges as never} />);
    await userEvent.click(screen.getByRole('tab', { name: /Needs review/ }));
    await userEvent.click(screen.getByRole('button', { name: /Review LVNV Funding/ }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/may be this debt sold or transferred/i)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Verify deletion' })).toBeDisabled();
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /I checked/ }));
    expect(within(dialog).getByRole('button', { name: 'Verify deletion' })).toBeEnabled();
  });

  it('requires a reason to reject', async () => {
    render(<DeletionChargesPanel {...props} charges={charges as never} />);
    await userEvent.click(screen.getByRole('button', { name: /Review Midland Credit/ }));
    const dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reject' }));
    expect(within(dialog).getByRole('button', { name: 'Confirm rejection' })).toBeDisabled();
  });

  it('never shows the raw account number', async () => {
    render(<DeletionChargesPanel {...props} charges={charges as never} />);
    await userEvent.click(screen.getByRole('button', { name: /Review Midland Credit/ }));
    expect(document.body.textContent).toContain('****1234');
    expect(document.body.textContent).not.toContain('5555111122221234');
  });

  it('closes the dialog with Escape', async () => {
    render(<DeletionChargesPanel {...props} charges={charges as never} />);
    await userEvent.click(screen.getByRole('button', { name: /Review Midland Credit/ }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('verifies a detected charge and reloads', async () => {
    render(<DeletionChargesPanel {...props} charges={charges as never} />);
    await userEvent.click(screen.getByRole('button', { name: /Review Midland Credit/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('checkbox', { name: /I checked/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Verify deletion' }));
    await waitFor(() => expect(props.onChanged).toHaveBeenCalled());
    const [url, init] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/workspace/deletion-charges/c-1');
    expect(JSON.parse(init.body as string)).toMatchObject({ clientId: 'client-1', action: 'verify' });
  });

  it('warns when the proof report was rejected and still requires acknowledgement', async () => {
    render(<DeletionChargesPanel {...props} charges={[rejectedProof] as never} />);
    await userEvent.click(screen.getByRole('tab', { name: /Needs review/ }));
    expect(screen.getByText(/proof report rejected/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Review Portfolio Recovery/ }));
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Verify deletion' })).toBeDisabled();
  });

  it('shows the plain-language message when the proof report is not approved', async () => {
    global.fetch = respond(409, { code: 'PROOF_REPORT_NOT_APPROVED', error: 'x' }) as never;
    render(<DeletionChargesPanel {...props} charges={charges as never} />);
    await userEvent.click(screen.getByRole('button', { name: /Review Midland Credit/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('checkbox', { name: /I checked/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Verify deletion' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/not been approved/i);
  });

  it('flags reinserted charges and tells staff to void an unpaid invoice first', async () => {
    global.fetch = respond(409, { code: 'INVOICE_UNPAID_VOID_FIRST', error: 'x', invoice_id: 'inv-1' }) as never;
    render(<DeletionChargesPanel {...props} charges={[flagged] as never} invoices={[{ id: 'inv-1', invoice_number: 'INV-77' }]} />);
    expect(screen.getByText(/Reinsertion flagged/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Review Cavalry/ }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm reinsertion' }));
    expect(await within(dialog).findByText(/Void invoice INV-77 first, then confirm again/)).toBeInTheDocument();
  });

  it('warns at the top when fee terms are not locked', () => {
    render(<DeletionChargesPanel {...props} charges={[]} feeTermsLocked={false} />);
    expect(screen.getByText(/Fee terms are not locked for this engagement/)).toBeInTheDocument();
  });
});
