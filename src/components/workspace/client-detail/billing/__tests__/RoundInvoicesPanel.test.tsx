import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { toast } from 'sonner';
import { RoundInvoicesPanel } from '@/components/workspace/client-detail/billing/RoundInvoicesPanel';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const verified = (id: string, round: number, amountCents: number, serviceEngagementId = 'eng-1') => ({ id, status: 'verified', serviceEngagementId, disputeRound: round, amountCents, invoiceLineItemId: null, reinsertionFlaggedAt: null });
const draft = {
  id: 'inv-1', invoiceNumber: 'INV-1', serviceEngagementId: 'eng-1', disputeRound: 2, status: 'draft', amountCents: 10000,
  lines: [
    { id: 'l1', kind: 'deletion', description: 'Midland Credit, Collection, Experian', amountCents: 15000, deletionChargeId: 'c1' },
    { id: 'l2', kind: 'reinsertion_credit', description: 'Credit: Cavalry, Collection, Equifax', amountCents: -5000, deletionChargeId: 'c2' },
  ],
};
const props = { clientId: 'client-1', engagementId: 'eng-1', onChanged: vi.fn() };

describe('RoundInvoicesPanel', () => {
  beforeEach(() => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ status: 'pending' }), { status: 200 })) as never;
    props.onChanged = vi.fn();
  });

  it('offers one Bill round button per round with verified unbilled charges', () => {
    const charges = [verified('a', 1, 15000), verified('b', 1, 5000), verified('c', 3, 7000), { ...verified('d', 2, 1000), invoiceLineItemId: 'x' }];
    render(<RoundInvoicesPanel {...props} charges={charges as never} invoices={[]} />);
    expect(screen.getByRole('button', { name: 'Bill round 1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Bill round 3' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Bill round 2' })).not.toBeInTheDocument();
    expect(screen.getByText(/2 deletions/)).toBeInTheDocument();
    expect(screen.getByText('$200.00')).toBeInTheDocument();
  });

  it('shows a draft with its lines, credit as a minus, total and an Issue button', () => {
    render(<RoundInvoicesPanel {...props} charges={[]} invoices={[draft] as never} />);
    expect(screen.getByText('Midland Credit, Collection, Experian')).toBeInTheDocument();
    expect(screen.getByText('−$50.00')).toBeInTheDocument();
    expect(screen.getByText('$100.00')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Issue invoice' })).toBeInTheDocument();
  });

  it('lists each blocker message when issuing is refused', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ code: 'INVOICE_NOT_PAYABLE', error: 'x', messages: ['Sales channel is not recorded.', 'Compliance gate incomplete.'] }), { status: 409 })) as never;
    render(<RoundInvoicesPanel {...props} charges={[]} invoices={[draft] as never} />);
    await userEvent.click(screen.getByRole('button', { name: 'Issue invoice' }));
    expect(await screen.findByText('Sales channel is not recorded.')).toBeInTheDocument();
    expect(screen.getByText('Compliance gate incomplete.')).toBeInTheDocument();
    expect(props.onChanged).not.toHaveBeenCalled();
  });

  it('only counts and bills charges from its own engagement', () => {
    const charges = [verified('a', 1, 15000), verified('b', 1, 99000, 'eng-2'), verified('c', 4, 5000, 'eng-2')];
    render(<RoundInvoicesPanel {...props} charges={charges as never} invoices={[]} />);
    expect(screen.getByText(/1 deletion verified/)).toBeInTheDocument();
    expect(screen.getByText('$150.00')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Bill round 4' })).not.toBeInTheDocument();
  });

  it('bills a round and reloads', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ invoice_id: 'i', total_cents: 100 }), { status: 201 })) as never;
    render(<RoundInvoicesPanel {...props} charges={[verified('a', 1, 15000)] as never} invoices={[]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Bill round 1' }));
    await waitFor(() => expect(props.onChanged).toHaveBeenCalled());
  });

  it('voids a draft with a reason and reloads', async () => {
    render(<RoundInvoicesPanel {...props} charges={[]} invoices={[draft] as never} />);
    await userEvent.click(screen.getByRole('button', { name: 'Void draft' }));
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Void draft' });
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText('Reason'), 'Wrong round');
    await userEvent.click(confirm);
    await waitFor(() => expect(props.onChanged).toHaveBeenCalled());
    const [url, init] = (global.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[0];
    expect(url).toBe('/api/workspace/billing/invoices/inv-1/void');
    expect(JSON.parse(init.body as string)).toEqual({ reason: 'Wrong round' });
  });

  it('shows the refusal and does not reload when voiding fails', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ code: 'X', error: 'Cannot void this invoice.' }), { status: 409 })) as never;
    render(<RoundInvoicesPanel {...props} charges={[]} invoices={[draft] as never} />);
    await userEvent.click(screen.getByRole('button', { name: 'Void draft' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Reason'), 'Oops');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Void draft' }));
    expect(await screen.findByText('Cannot void this invoice.')).toBeInTheDocument();
    expect(props.onChanged).not.toHaveBeenCalled();
  });

  it('keeps the void dialog open with the typed reason when voiding fails', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ code: 'X', error: 'Cannot void this invoice.' }), { status: 409 })) as never;
    render(<RoundInvoicesPanel {...props} charges={[]} invoices={[draft] as never} />);
    await userEvent.click(screen.getByRole('button', { name: 'Void draft' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Reason'), 'Oops');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Void draft' }));
    expect(await within(dialog).findByText('Cannot void this invoice.')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(within(screen.getByRole('dialog')).getByLabelText('Reason')).toHaveValue('Oops');
  });

  it('closes the void dialog after a successful void', async () => {
    render(<RoundInvoicesPanel {...props} charges={[]} invoices={[draft] as never} />);
    await userEvent.click(screen.getByRole('button', { name: 'Void draft' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Reason'), 'Wrong round');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Void draft' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('shows one Late removals row and Bill late removals button for verified charges from issued rounds', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ invoice_id: 'inv-late', total_cents: 35000 }), { status: 201 })) as never;
    const issuedR1 = { ...draft, id: 'inv-r1', invoiceNumber: 'INV-R1', disputeRound: 1, status: 'paid' };
    const issuedR2 = { ...draft, id: 'inv-r2', invoiceNumber: 'INV-R2', disputeRound: 2, status: 'pending' };
    const charges = [verified('a', 1, 15000), verified('b', 2, 20000)];
    render(<RoundInvoicesPanel {...props} charges={charges as never} invoices={[issuedR1, issuedR2] as never} />);

    expect(screen.getByText(/Late removals: 2 deletions verified after their round was billed/)).toBeInTheDocument();
    expect(screen.getByText('$350.00')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Bill late removals' }));
    await waitFor(() => expect(props.onChanged).toHaveBeenCalled());
    const [url, init] = (global.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[0];
    expect(url).toBe('/api/workspace/clients/client-1/round-invoices');
    expect(JSON.parse(init.body as string)).toEqual({ engagementId: 'eng-1', lateRemovals: true });
  });

  it('shows a plain hint instead of a late button when the round live invoice is still a draft, without empty state', () => {
    const draftR2 = { ...draft, id: 'inv-r2', invoiceNumber: 'INV-R2', disputeRound: 2, status: 'draft' };
    const charges = [verified('a', 2, 15000), verified('b', 2, 10000)];
    render(<RoundInvoicesPanel {...props} charges={charges as never} invoices={[draftR2] as never} />);

    expect(screen.getByText('2 deletions were verified after the Round 2 draft was made. Void that draft and bill Round 2 again to include them.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Bill late removals' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Bill round 2' })).not.toBeInTheDocument();
    expect(screen.queryByText(/No verified deletions are waiting to be billed/)).not.toBeInTheDocument();
  });

  it('hides the Bill late removals button while a draft late invoice exists and explains later deletions wait', () => {
    const issuedR1 = { ...draft, id: 'inv-r1', invoiceNumber: 'INV-R1', disputeRound: 1, status: 'paid' };
    const lateDraft = { ...draft, id: 'inv-late', invoiceNumber: 'INV-L1', disputeRound: null, lateRemovals: true, status: 'draft' };
    const charges = [verified('a', 1, 15000)];
    render(<RoundInvoicesPanel {...props} charges={charges as never} invoices={[issuedR1, lateDraft] as never} />);

    expect(screen.queryByRole('button', { name: 'Bill late removals' })).not.toBeInTheDocument();
    expect(screen.getByText(/Issue or void/i)).toBeInTheDocument();
    expect(screen.getByText('Late removals')).toBeInTheDocument();
  });

  it('says a later round draft also adds late removals, only for rounds after them, with the full amount', () => {
    const issuedR2 = { ...draft, id: 'inv-r2', invoiceNumber: 'INV-R2', disputeRound: 2, status: 'pending' };
    const charges = [verified('late', 2, 10000), verified('r3', 3, 20000), verified('r1', 1, 5000)];
    render(<RoundInvoicesPanel {...props} charges={charges as never} invoices={[issuedR2] as never} />);
    expect(screen.getAllByText(/also adds/)).toHaveLength(1);
    expect(screen.getByText('Billing round 3 also adds 1 deletion ($100.00) verified late in earlier rounds, for $300.00 before any credits.')).toBeInTheDocument();
  });

  it('shows a refused late-removals draft as a toast and in the row', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ code: 'NOTHING_TO_BILL' }), { status: 409 })) as never;
    const issuedR1 = { ...draft, id: 'inv-r1', invoiceNumber: 'INV-R1', disputeRound: 1, status: 'paid' };
    render(<RoundInvoicesPanel {...props} charges={[verified('a', 1, 15000)] as never} invoices={[issuedR1] as never} />);
    await userEvent.click(screen.getByRole('button', { name: 'Bill late removals' }));
    expect(await screen.findByText('There are no verified deletions left to bill.')).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith('There are no verified deletions left to bill.');
  });

  it('labels late-removals invoices as Late removals and never Round -1', () => {
    const lateFlagged = { ...draft, id: 'inv-late-1', invoiceNumber: 'INV-L1', disputeRound: null, lateRemovals: true, status: 'pending' };
    const lateRawNeg = { ...draft, id: 'inv-late-2', invoiceNumber: 'INV-L2', disputeRound: -2, status: 'paid' };
    render(<RoundInvoicesPanel {...props} charges={[]} invoices={[lateFlagged, lateRawNeg] as never} />);

    expect(screen.getAllByText('Late removals')).toHaveLength(2);
    expect(screen.queryByText(/Round -/)).not.toBeInTheDocument();
  });
});
