import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { DeletionChargesPanel, summarizeBackfill } from '@/components/workspace/client-detail/billing/DeletionChargesPanel';
import { REVIEW_REASONS } from '@/lib/deletion-review-reasons';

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

  it('shows staff corrections as evidence next to the original values', async () => {
    const corrected = {
      ...charges[0],
      matchSignals: { kind: 'gone', corrections: [{ field: 'account_number', original: '****1234', corrected: '****9876', reason: 'Misread', at: '2026-12-01T00:00:00.000Z' }] },
    };
    render(<DeletionChargesPanel {...props} charges={[corrected] as never} />);
    await userEvent.click(screen.getByRole('button', { name: /Review Midland Credit/ }));
    const list = within(screen.getByRole('dialog')).getByRole('list', { name: 'Staff corrections' });
    expect(list).toHaveTextContent('Corrected by staff: Account number ****1234 → ****9876 (Misread)');
  });

  it('says when the match evidence cannot be read, and offers only to reject', async () => {
    render(<DeletionChargesPanel {...props} charges={[{ ...charges[0], matchSignals: null, matchSignalsUnreadable: true }] as never} />);
    await userEvent.click(screen.getByRole('button', { name: /Review Midland Credit/ }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText(/match evidence for this deletion cannot be read/i)).toBeInTheDocument();
    expect(dialog.queryByText(/possible match was found/i)).not.toBeInTheDocument();
    await userEvent.click(dialog.getByRole('checkbox'));
    expect(dialog.getByRole('button', { name: 'Verify deletion' })).toBeDisabled();
    expect(dialog.getByRole('button', { name: 'Reject' })).toBeEnabled();
  });

  it('explains why a manual item always needs review', async () => {
    const manual = { ...charges[1], matchSignals: { kind: 'gone', reviewReason: 'manual_item' } };
    render(<DeletionChargesPanel {...props} charges={[manual] as never} />);
    await userEvent.click(screen.getByRole('tab', { name: /Needs review/ }));
    await userEvent.click(screen.getByRole('button', { name: /Review LVNV Funding/ }));
    expect(within(screen.getByRole('dialog')).getByText(/added this item by hand/i)).toBeInTheDocument();
  });

  describe('why a removal is held for review', () => {
    async function shownFor(matchSignals: Record<string, unknown>) {
      const view = render(<DeletionChargesPanel {...props} charges={[{ ...charges[1], matchSignals }] as never} />);
      await userEvent.click(screen.getByRole('tab', { name: /Needs review/ }));
      const list = screen.getByRole('button', { name: /Review LVNV Funding/ }).closest('li')!.textContent!;
      await userEvent.click(screen.getByRole('button', { name: /Review LVNV Funding/ }));
      const dialog = screen.getByRole('dialog').textContent!;
      view.unmount();
      return { list, dialog };
    }

    it('has a text for every reason a removal can be held for, as the first and as the second reason', async () => {
      const unknown = await shownFor({ reviewReason: 'not_a_reason' });
      for (const reason of REVIEW_REASONS) {
        const first = await shownFor({ reviewReason: reason });
        expect(first.list, reason).not.toBe(unknown.list);
        // The window says a rejected proof report through its own flag.
        if (reason !== 'proof_report_rejected') expect(first.dialog, reason).not.toBe(unknown.dialog);
        const second = await shownFor({ reviewReason: 'not_a_reason', priorReviewReason: reason });
        expect(second.list, reason).not.toBe(unknown.list);
        expect(second.dialog, reason).not.toBe(unknown.dialog);
      }
    });

    it('says a dispute was sent before the fee terms, alone, as the second reason and on a past deletion', async () => {
      for (const signals of [
        { reviewReason: 'pre_terms_dispute' },
        { reviewReason: 'manual_item', priorReviewReason: 'pre_terms_dispute' },
        { reviewReason: 'backfill', priorReviewReason: 'pre_terms_dispute', source: 'backfill' },
      ]) {
        const shown = await shownFor({ kind: 'gone', reason: 'no_candidate', ...signals });
        expect(shown.list).toMatch(/Sent before the (current )?fee terms, or by the date of an older invoice/);
        expect(shown.dialog).toMatch(/sent before the current fee terms/i);
      }
    });

    it('keeps the other reasons in the list when the proof report was rejected', async () => {
      const { list } = await shownFor({ kind: 'gone', reviewReason: 'manual_item', priorReviewReason: 'pre_terms_dispute', proofReportRejected: true });
      expect(list).toContain('Proof report rejected');
      expect(list).toContain('Added by hand');
      expect(list).toContain('Sent before the fee terms');
      const only = await shownFor({ kind: 'gone', reviewReason: 'proof_report_rejected', proofReportRejected: true });
      expect(only.list.match(/Proof report rejected/g)).toHaveLength(1);
    });

    it('keeps saying what the matching found when another reason comes first', async () => {
      const shown = await shownFor({ kind: 'uncertain', reason: 'weak_candidate', reviewReason: 'pre_terms_dispute' });
      expect(shown.list).toContain('Something similar is still on the report');
      expect(shown.dialog).toContain('Something similar is still on the report');
    });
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

  it('flags reinserted charges and links the void-first invoice by id, with the server message', async () => {
    global.fetch = respond(409, { code: 'INVOICE_UNPAID_VOID_FIRST', error: 'This invoice is unpaid.', invoice_id: 'inv-1' }) as never;
    render(<DeletionChargesPanel {...props} charges={[flagged] as never} invoices={[{ id: 'inv-1', invoice_number: 'INV-77' }]} />);
    expect(screen.getByText(/Reinsertion flagged/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Review Cavalry/ }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm reinsertion' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('This invoice is unpaid.');
    expect(within(alert).getByRole('link', { name: /Void invoice INV-77/ })).toHaveAttribute('href', '#invoice-inv-1');
    expect(alert).toHaveTextContent(/first, then confirm again/);
  });

  it.each(['reversed', 'rejected'])('does not treat a flag on a %s charge as open', async (status) => {
    const stale = { ...flagged, status, refundPaymentId: 'p-1' };
    render(<DeletionChargesPanel {...props} charges={[stale] as never} />);
    expect(screen.queryByLabelText('Reinsertion flags')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: new RegExp(status === 'reversed' ? 'Reversed' : 'Detected') }));
    expect(screen.queryByText(/Reinsertion flagged/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Review Cavalry/ })).not.toBeInTheDocument();
  });

  it('offers Settle credit for a reversed charge with an open credit and settles by refund', async () => {
    const reversed = { ...flagged, id: 'c-5', status: 'reversed', reinsertionFlaggedAt: null, refundPaymentId: null, creditLineItemId: null };
    render(<DeletionChargesPanel {...props} charges={[reversed] as never} refunds={[{ id: 'pay-1', invoice_id: 'inv-1', amount_cents: 12000, received_at: '2026-11-10T00:00:00.000Z' }]} invoices={[{ id: 'inv-1', invoice_number: 'INV-77' }]} />);
    await userEvent.click(screen.getByRole('tab', { name: /Reversed/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Settle credit for Cavalry' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Settle by refund' })).toBeDisabled();
    await userEvent.selectOptions(within(dialog).getByLabelText(/Settle this credit/), 'pay-1');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Settle by refund' }));
    await waitFor(() => expect(props.onChanged).toHaveBeenCalled());
    const [url, init] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/workspace/deletion-charges/c-5/reinsertion');
    expect(JSON.parse(init.body as string)).toMatchObject({ action: 'settle_by_refund', refundPaymentId: 'pay-1' });
  });

  it('offers no Settle credit once the credit is settled', async () => {
    const settled = { ...flagged, status: 'reversed', reinsertionFlaggedAt: null, refundPaymentId: 'pay-1' };
    render(<DeletionChargesPanel {...props} charges={[settled] as never} />);
    await userEvent.click(screen.getByRole('tab', { name: /Reversed/ }));
    expect(screen.queryByRole('button', { name: /Settle credit/ })).not.toBeInTheDocument();
  });

  it('requires a reason to dismiss a reinsertion flag', async () => {
    render(<DeletionChargesPanel {...props} charges={[flagged] as never} />);
    await userEvent.click(screen.getByRole('button', { name: /Review Cavalry/ }));
    const dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Dismiss' }));
    expect(within(dialog).getByRole('button', { name: 'Confirm dismissal' })).toBeDisabled();
    await userEvent.type(within(dialog).getByRole('textbox'), 'Report was wrong');
    expect(within(dialog).getByRole('button', { name: 'Confirm dismissal' })).toBeEnabled();
  });

  it('refreshes the list when the charge changed under the reviewer', async () => {
    global.fetch = respond(409, { code: 'STATUS_CHANGED', error: 'x' }) as never;
    render(<DeletionChargesPanel {...props} charges={charges as never} />);
    await userEvent.click(screen.getByRole('button', { name: /Review Midland Credit/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('checkbox', { name: /I checked/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Verify deletion' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/changed while you were looking/i);
    expect(props.onChanged).toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('shows the acknowledgement message when the server asks for it', async () => {
    global.fetch = respond(400, { code: 'ACKNOWLEDGEMENT_REQUIRED', error: 'x' }) as never;
    render(<DeletionChargesPanel {...props} charges={charges as never} />);
    await userEvent.click(screen.getByRole('button', { name: /Review Midland Credit/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('checkbox', { name: /I checked/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Verify deletion' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Confirm you checked the flagged signal/);
  });

  it('on POSSIBLE_DUPLICATE_CHARGE shows existing charge details, requires confirming different account, then verifies with confirmation', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        code: 'POSSIBLE_DUPLICATE_CHARGE',
        error: 'This client already has a deletion charge for this account at this bureau.',
        possible_duplicates: [{
          id: 'c-old',
          round: 1,
          status: 'invoiced',
          creditor_name: 'Midland Credit',
          account_number_masked: '****1234',
          detected_at: '2026-02-15T12:00:00.000Z',
        }],
      }), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'verified', draft_invoice_id: null }), { status: 200 }));
    global.fetch = fetchMock as never;

    render(<DeletionChargesPanel {...props} charges={charges as never} />);
    await userEvent.click(screen.getByRole('button', { name: /Review Midland Credit/ }));
    const dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /I checked/ }));
    const verify = within(dialog).getByRole('button', { name: 'Verify deletion' });
    await userEvent.click(verify);

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/already has a deletion charge for this account/i);
    const list = within(dialog).getByRole('list', { name: /Existing matching charges/i });
    expect(list).toHaveTextContent('Midland Credit');
    expect(list).toHaveTextContent('****1234');
    expect(list).toHaveTextContent(/Round 1/);
    expect(list).toHaveTextContent(/Invoiced/);
    expect(list).toHaveTextContent(/Feb 15, 2026/);

    const confirmBox = within(dialog).getByRole('checkbox', { name: 'This is a different account' });
    expect(confirmBox).not.toBeChecked();
    expect(verify).toBeDisabled();

    await userEvent.click(confirmBox);
    expect(verify).toBeEnabled();

    await userEvent.click(verify);
    await waitFor(() => expect(props.onChanged).toHaveBeenCalled());
    const [, secondInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(JSON.parse(secondInit.body as string)).toMatchObject({
      clientId: 'client-1',
      action: 'verify',
      acknowledgedFlag: true,
      confirmedDifferentFrom: ['c-old'],
    });
  });

  it('resets the different-account confirmation when another charge is opened', async () => {
    const twoDetected = [
      charges[0],
      { ...charges[0], id: 'c-other', creditorName: 'Chase Bank', accountNumberMasked: '****9999' },
    ];
    global.fetch = respond(409, {
      code: 'POSSIBLE_DUPLICATE_CHARGE',
      error: 'Account numbers could not be compared.',
      possible_duplicates: [{
        id: 'c-old',
        round: 1,
        status: 'verified',
        creditor_name: 'Midland Credit',
        account_number_masked: null,
        detected_at: '2026-02-15T12:00:00.000Z',
      }],
    }) as never;

    render(<DeletionChargesPanel {...props} charges={twoDetected as never} />);
    await userEvent.click(screen.getByRole('button', { name: /Review Midland Credit/ }));
    const firstDialog = screen.getByRole('dialog');
    await userEvent.click(within(firstDialog).getByRole('checkbox', { name: /I checked/ }));
    await userEvent.click(within(firstDialog).getByRole('button', { name: 'Verify deletion' }));
    const confirmBox = await within(firstDialog).findByRole('checkbox', { name: 'This is a different account' });
    await userEvent.click(confirmBox);
    expect(confirmBox).toBeChecked();

    await userEvent.click(within(firstDialog).getByRole('button', { name: 'Close' }));
    await userEvent.click(screen.getByRole('button', { name: /Review Chase Bank/ }));
    const secondDialog = screen.getByRole('dialog');
    expect(within(secondDialog).queryByRole('checkbox', { name: 'This is a different account' })).not.toBeInTheDocument();
    expect(within(secondDialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(secondDialog).getByRole('checkbox', { name: /I checked/ })).not.toBeChecked();
  });

  it('sends only one request when Verify is clicked twice', async () => {
    let release: (response: Response) => void = () => {};
    global.fetch = vi.fn(() => new Promise<Response>((resolve) => { release = resolve; })) as never;
    render(<DeletionChargesPanel {...props} charges={charges as never} />);
    await userEvent.click(screen.getByRole('button', { name: /Review Midland Credit/ }));
    const dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /I checked/ }));
    const verify = within(dialog).getByRole('button', { name: 'Verify deletion' });
    await userEvent.click(verify);
    await userEvent.click(verify);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(verify).toBeDisabled();
    release(new Response(JSON.stringify({ status: 'verified', draft_invoice_id: null }), { status: 200 }));
    await waitFor(() => expect(props.onChanged).toHaveBeenCalled());
  });

  it('warns at the top when fee terms are not locked', () => {
    render(<DeletionChargesPanel {...props} charges={[]} feeTermsLocked={false} />);
    expect(screen.getByText(/Fee terms are not locked for this engagement/)).toBeInTheDocument();
  });

  describe('review past deletions', () => {
    it('posts the engagement, disables while pending, then summarizes created and skipped', async () => {
      let release: (response: Response) => void = () => undefined;
      global.fetch = vi.fn(() => new Promise<Response>((resolve) => { release = resolve; })) as never;
      render(<DeletionChargesPanel {...props} charges={charges as never} />);
      const button = screen.getByRole('button', { name: 'Review past deletions' });
      await userEvent.click(button);
      expect(button).toBeDisabled();
      const [url, init] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('/api/workspace/clients/client-1/deletion-charges/backfill');
      expect(JSON.parse(init.body as string)).toEqual({ engagementId: 'eng-1' });
      release(new Response(JSON.stringify({ created: 2, skipped: [{ disputeId: 'd1', reason: 'still_present' }, { disputeId: 'd2', reason: 'no_response_date' }] }), { status: 200 }));
      const status = await screen.findByRole('status');
      expect(status.textContent).toMatch(/2 past deletions added for review/);
      expect(status.textContent).toMatch(/Skipped 2: 1 still on the newer report, 1 no response date recorded/);
      expect(status.textContent).not.toMatch(/still_present|no_response_date/);
      await waitFor(() => expect(props.onChanged).toHaveBeenCalled());
      expect(button).toBeEnabled();
    });

    it('shows a plain-language error and does not reload when refused', async () => {
      global.fetch = respond(409, { code: 'NOT_PAY_PER_DELETE', error: 'Backfill skipped' }) as never;
      const { toast } = await import('sonner');
      render(<DeletionChargesPanel {...props} charges={charges as never} />);
      await userEvent.click(screen.getByRole('button', { name: 'Review past deletions' }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This client is not billed per deletion.'));
      expect(props.onChanged).not.toHaveBeenCalled();
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });

    it('is not offered without an engagement', () => {
      render(<DeletionChargesPanel {...props} engagementId={undefined} charges={charges as never} />);
      expect(screen.queryByRole('button', { name: 'Review past deletions' })).not.toBeInTheDocument();
    });
  });

  describe('multi-type charge choice', () => {
    const multiType = {
      ...base,
      id: 'c-multi',
      bureau: 'experian',
      creditorName: 'Capital One',
      accountNumberMasked: '****4321',
      itemType: 'collection',
      amountCents: 15000,
      status: 'needs_review',
      matchSignals: { kind: 'gone', reviewReason: 'item_types_disagree' },
      typeChoices: [
        { itemType: 'collection', amountCents: 15000 },
        { itemType: 'charge_off', amountCents: 22500 },
      ],
    };

    it('says the type and price are still to be chosen instead of the default price in the row while awaiting review', async () => {
      render(<DeletionChargesPanel {...props} charges={[multiType] as never} />);
      await userEvent.click(screen.getByRole('tab', { name: /Needs review/ }));
      const panel = screen.getByRole('tabpanel');
      expect(panel).toHaveTextContent('Type and price to be chosen');
      expect(panel).not.toHaveTextContent('$150.00');
    });

    it('shows options and prices with nothing preselected, hides default price until chosen, keeps Verify disabled until chosen, and sends chosenItemType with no amount', async () => {
      render(<DeletionChargesPanel {...props} charges={[multiType] as never} />);
      await userEvent.click(screen.getByRole('tab', { name: /Needs review/ }));
      await userEvent.click(screen.getByRole('button', { name: /Review Capital One/ }));
      const dialog = screen.getByRole('dialog');

      expect(within(dialog).getByText('This account has items of different types at this bureau. Choose the one that sets the price.')).toBeInTheDocument();
      expect(within(dialog).queryByText(/cannot be edited/i)).not.toBeInTheDocument();
      expect(within(dialog).getAllByText(/Type and price to be chosen/i).length).toBeGreaterThanOrEqual(2);
      const before = within(dialog).getByRole('region', { name: 'Before' });
      expect(before).toHaveTextContent(/Type and price to be chosen/i);
      expect(before).not.toHaveTextContent(/Collection/);

      const group = within(dialog).getByRole('group', { name: 'Which type sets the price?' });
      const collectionRadio = within(group).getByRole('radio', { name: 'Collection, $150.00' });
      const chargeOffRadio = within(group).getByRole('radio', { name: 'Charge-off, $225.00' });
      expect(collectionRadio).not.toBeChecked();
      expect(chargeOffRadio).not.toBeChecked();

      const verify = within(dialog).getByRole('button', { name: 'Verify deletion' });
      await userEvent.click(within(dialog).getByRole('checkbox', { name: /I checked/ }));
      expect(verify).toBeDisabled();

      await userEvent.click(chargeOffRadio);
      expect(chargeOffRadio).toBeChecked();
      expect(verify).toBeEnabled();

      await userEvent.click(verify);
      await waitFor(() => expect(props.onChanged).toHaveBeenCalled());
      const [url, init] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('/api/workspace/deletion-charges/c-multi');
      const body = JSON.parse(init.body as string);
      expect(body).toMatchObject({ clientId: 'client-1', action: 'verify', acknowledgedFlag: true, chosenItemType: 'charge_off' });
      expect(body).not.toHaveProperty('amountCents');
      expect(body).not.toHaveProperty('amount');
    });

    it('locks the choice and Reject while the charge is being verified', async () => {
      let finish: (value: unknown) => void = () => {};
      vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { finish = resolve; })));
      render(<DeletionChargesPanel {...props} charges={[multiType] as never} />);
      await userEvent.click(screen.getByRole('tab', { name: /Needs review/ }));
      await userEvent.click(screen.getByRole('button', { name: /Review Capital One/ }));
      const dialog = screen.getByRole('dialog');
      const other = within(dialog).getByRole('radio', { name: 'Collection, $150.00' });
      await userEvent.click(within(dialog).getByRole('radio', { name: 'Charge-off, $225.00' }));
      await userEvent.click(within(dialog).getByRole('checkbox', { name: /I checked/ }));
      await userEvent.click(within(dialog).getByRole('button', { name: 'Verify deletion' }));

      expect(other).toBeDisabled();
      expect(within(dialog).getByRole('button', { name: 'Reject' })).toBeDisabled();
      await userEvent.click(other);
      expect(other).not.toBeChecked();

      finish({ ok: true, status: 200, json: async () => ({ status: 'verified', draft_invoice_id: null }) });
      await waitFor(() => expect(props.onChanged).toHaveBeenCalled());
    });

    it('shows no type selector for single-type charges or legacy item_types_disagree charges without choices', async () => {
      const legacy = { ...multiType, id: 'c-legacy', typeChoices: undefined };
      render(<DeletionChargesPanel {...props} charges={[charges[0], legacy] as never} />);
      await userEvent.click(screen.getByRole('button', { name: /Review Midland Credit/ }));
      expect(within(screen.getByRole('dialog')).queryByRole('group', { name: 'Which type sets the price?' })).not.toBeInTheDocument();
      await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));

      await userEvent.click(screen.getByRole('tab', { name: /Needs review/ }));
      await userEvent.click(screen.getByRole('button', { name: /Review Capital One/ }));
      const legacyDialog = screen.getByRole('dialog');
      expect(within(legacyDialog).queryByRole('group', { name: 'Which type sets the price?' })).not.toBeInTheDocument();
      expect(within(legacyDialog).getByText(/price cannot be edited/i)).toBeInTheDocument();
    });

    it('refreshes the list on ITEM_TYPE_NOT_ALLOWED and ITEM_TYPE_REQUIRED', async () => {
      for (const code of ['ITEM_TYPE_NOT_ALLOWED', 'ITEM_TYPE_REQUIRED']) {
        props.onChanged = vi.fn();
        global.fetch = respond(400, { code, error: 'Server refusal' }) as never;
        const { unmount } = render(<DeletionChargesPanel {...props} charges={[multiType] as never} />);
        await userEvent.click(screen.getByRole('tab', { name: /Needs review/ }));
        await userEvent.click(screen.getByRole('button', { name: /Review Capital One/ }));
        const dialog = screen.getByRole('dialog');
        await userEvent.click(within(dialog).getByRole('radio', { name: 'Charge-off, $225.00' }));
        await userEvent.click(within(dialog).getByRole('checkbox', { name: /I checked/ }));
        await userEvent.click(within(dialog).getByRole('button', { name: 'Verify deletion' }));
        expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
        expect(props.onChanged).toHaveBeenCalled();
        unmount();
      }
    });

    it('resets the chosen type when another multi-type charge is opened, and shows the verified type and price once verified', async () => {
      const secondMulti = { ...multiType, id: 'c-multi-2', creditorName: 'Discover' };
      const verifiedMulti = { ...multiType, id: 'c-multi-verified', creditorName: 'Amex', status: 'verified', itemType: 'charge_off', amountCents: 22500 };
      render(<DeletionChargesPanel {...props} charges={[multiType, secondMulti, verifiedMulti] as never} />);
      await userEvent.click(screen.getByRole('tab', { name: /Needs review/ }));
      await userEvent.click(screen.getByRole('button', { name: /Review Capital One/ }));
      const firstDialog = screen.getByRole('dialog');
      await userEvent.click(within(firstDialog).getByRole('radio', { name: 'Charge-off, $225.00' }));
      expect(within(firstDialog).getByRole('radio', { name: 'Charge-off, $225.00' })).toBeChecked();
      await userEvent.click(within(firstDialog).getByRole('button', { name: 'Close' }));

      await userEvent.click(screen.getByRole('button', { name: /Review Discover/ }));
      const secondDialog = screen.getByRole('dialog');
      expect(within(secondDialog).getByRole('radio', { name: 'Collection, $150.00' })).not.toBeChecked();
      expect(within(secondDialog).getByRole('radio', { name: 'Charge-off, $225.00' })).not.toBeChecked();
      await userEvent.click(within(secondDialog).getByRole('button', { name: 'Close' }));

      await userEvent.click(screen.getByRole('tab', { name: /Verified/ }));
      const verifiedPanel = screen.getByRole('tabpanel');
      expect(verifiedPanel).toHaveTextContent('Charge-off');
      expect(verifiedPanel).toHaveTextContent('$225.00');
      expect(verifiedPanel).not.toHaveTextContent('Type and price to be chosen');
    });

    it('hides the type selector when rejecting and lets staff reject without picking a type', async () => {
      render(<DeletionChargesPanel {...props} charges={[multiType] as never} />);
      await userEvent.click(screen.getByRole('tab', { name: /Needs review/ }));
      await userEvent.click(screen.getByRole('button', { name: /Review Capital One/ }));
      const dialog = screen.getByRole('dialog');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Reject' }));
      expect(within(dialog).queryByRole('group', { name: 'Which type sets the price?' })).not.toBeInTheDocument();
      await userEvent.type(within(dialog).getByRole('textbox'), 'Still on report');
      expect(within(dialog).getByRole('button', { name: 'Confirm rejection' })).toBeEnabled();
    });
  });

  describe('backfilled charges', () => {
    const backfilled = {
      ...base, id: 'c-5', bureau: 'experian', creditorName: 'Old Collector', accountNumberMasked: '****5', itemType: 'collection', amountCents: 8000,
      status: 'needs_review', proofKind: 'report_absence',
      matchSignals: { kind: 'uncertain', reason: 'possible_transfer', reviewReason: 'backfill', priorReviewReason: undefined, source: 'backfill', legacyInvoiceNumbers: ['INV-1'] },
    };
    const noProof = {
      ...base, id: 'c-6', bureau: 'equifax', creditorName: 'No Proof Co', accountNumberMasked: null, itemType: 'collection', amountCents: 8000,
      status: 'needs_review', proofKind: 'bureau_letter', proofReportId: null, proofDocumentName: null, matchConfidence: null,
      matchSignals: { reason: 'backfill_without_report', reviewReason: 'backfill_without_report', source: 'backfill' },
    };

    it('shows the specific reason and the legacy invoice notice next to the past-deletion label', async () => {
      render(<DeletionChargesPanel {...props} charges={[backfilled] as never} />);
      await userEvent.click(screen.getByRole('tab', { name: /Needs review/ }));
      expect(screen.getByText('Past deletion, check before billing')).toBeInTheDocument();
      expect(screen.getByText('Debt may have been transferred to another collector, not deleted')).toBeInTheDocument();
      expect(screen.getByText('Engagement also has legacy invoices: check before billing')).toBeInTheDocument();
    });

    it('maps a missing tradeline identity to plain language', async () => {
      const item = { ...backfilled, matchSignals: { ...backfilled.matchSignals, reason: undefined, priorReviewReason: 'no_tradeline_identity' } };
      render(<DeletionChargesPanel {...props} charges={[item] as never} />);
      await userEvent.click(screen.getByRole('tab', { name: /Needs review/ }));
      expect(screen.getByText('Could not identify this account')).toBeInTheDocument();
    });

    it('warns in the review dialog about both a possible transfer and a doubtful price', async () => {
      const item = { ...backfilled, matchSignals: { ...backfilled.matchSignals, priorReviewReason: 'item_types_disagree' } };
      render(<DeletionChargesPanel {...props} charges={[item] as never} />);
      await userEvent.click(screen.getByRole('tab', { name: /Needs review/ }));
      await userEvent.click(screen.getByRole('button', { name: /Review Old Collector/ }));
      const dialog = screen.getByRole('dialog');
      expect(within(dialog).getByText(/may be this debt sold or transferred/)).toBeInTheDocument();
      expect(within(dialog).getByText(/so the price needs checking/)).toBeInTheDocument();
    });

    it('blocks verifying a charge with no proof on file and points to rejecting it', async () => {
      render(<DeletionChargesPanel {...props} charges={[noProof] as never} />);
      await userEvent.click(screen.getByRole('tab', { name: /Needs review/ }));
      await userEvent.click(screen.getByRole('button', { name: /Review No Proof Co/ }));
      const dialog = screen.getByRole('dialog');
      expect(within(dialog).getAllByText(/No proof on file — reject this and upload the bureau letter/).length).toBeGreaterThan(0);
      await userEvent.click(within(dialog).getByRole('checkbox', { name: /I checked/ }));
      expect(within(dialog).getByRole('button', { name: 'Verify deletion' })).toBeDisabled();
      expect(within(dialog).getByRole('button', { name: 'Reject' })).toBeEnabled();
    });
  });
});

describe('summarizeBackfill', () => {
  it('explains a dispute skipped for having no recorded send date', () => {
    expect(summarizeBackfill({ created: 0, skipped: [{ reason: 'missing_send_date' }] }))
      .toBe('No past deletions to add. Skipped 1: 1 dispute has no recorded send date.');
  });
});
