import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi, beforeEach } from 'vitest';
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
});
