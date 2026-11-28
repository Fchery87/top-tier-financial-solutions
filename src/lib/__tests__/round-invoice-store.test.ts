import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

vi.mock('@/db/client', () => ({ db: { select: vi.fn(), transaction: vi.fn() } }));

import { releaseChargesForVoidedInvoice, settleCreditsForRefundedInvoice } from '@/lib/round-invoice-store';

const NOW = new Date('2027-02-01T00:00:00.000Z');

/** A tx stand-in: selects answer in order; every update and insert records its set/values payload. */
function recordingTx(selects: unknown[][], updateRows: unknown[] = [{ id: 'updated' }]) {
  const sets: Array<Record<string, unknown>> = [];
  const inserts: Array<Record<string, unknown>> = [];
  const select = vi.fn();
  for (const rows of selects) select.mockReturnValueOnce(queryChain(rows));
  const tx = {
    select,
    update: vi.fn(() => {
      const chain = queryChain(updateRows);
      chain.set.mockImplementation((values: Record<string, unknown>) => {
        sets.push(values);
        return chain;
      });
      return chain;
    }),
    insert: vi.fn(() => {
      const chain = queryChain(undefined);
      chain.values.mockImplementation((values: Record<string, unknown>) => {
        inserts.push(values);
        return chain;
      });
      return chain;
    }),
  };
  return { tx, sets, inserts };
}

/** Like recordingTx, but answers the id-ordered charge pre-lock (the second select) with an empty result. */
function lockedTx(selects: unknown[][], updateRows: unknown[] = [{ id: 'updated' }]) {
  return recordingTx([selects[0], [], ...selects.slice(1)], updateRows);
}

describe('releaseChargesForVoidedInvoice', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns an invoiced charge to verified and unbinds it from the line', async () => {
    const { tx, sets, inserts } = lockedTx([
      [{ id: 'line-1', kind: 'deletion', deletionChargeId: 'dc-1' }],
      [{ id: 'dc-1', clientId: 'client-1', status: 'invoiced', invoiceLineItemId: 'line-1', creditLineItemId: null }],
    ]);
    await releaseChargesForVoidedInvoice(tx as never, 'inv-1', NOW, { actorUserId: 'staff-1', ipAddress: '1.2.3.4' });
    expect(sets).toEqual([{ status: 'verified', invoiceLineItemId: null, updatedAt: NOW }]);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ action: 'deletion_charge_released', invoiceId: 'inv-1', performedById: 'staff-1', ipAddress: '1.2.3.4' });
    expect(JSON.parse(inserts[0].details as string)).toMatchObject({ deletion_charge_id: 'dc-1', from: 'invoiced', to: 'verified', invoice_line_item_id: 'line-1' });
  });

  it('unbinds a verified charge from a voided draft and keeps it verified', async () => {
    const { tx, sets } = lockedTx([
      [{ id: 'line-1', kind: 'deletion', deletionChargeId: 'dc-1' }],
      [{ id: 'dc-1', clientId: 'client-1', status: 'verified', invoiceLineItemId: 'line-1', creditLineItemId: null }],
    ]);
    await releaseChargesForVoidedInvoice(tx as never, 'inv-1', NOW);
    expect(sets).toEqual([{ status: 'verified', invoiceLineItemId: null, updatedAt: NOW }]);
  });

  it('reopens an applied reinsertion credit', async () => {
    const { tx, sets, inserts } = lockedTx([
      [{ id: 'line-2', kind: 'reinsertion_credit', deletionChargeId: 'dc-9' }],
      [{ id: 'dc-9', clientId: 'client-1', status: 'reversed', invoiceLineItemId: 'old-line', creditLineItemId: 'line-2' }],
    ]);
    await releaseChargesForVoidedInvoice(tx as never, 'inv-1', NOW);
    expect(sets).toEqual([{ creditLineItemId: null, updatedAt: NOW }]);
    expect(inserts[0]).toMatchObject({ action: 'reinsertion_credit_released' });
  });

  it('returns a reinsertion-flagged charge to verified with its flag kept, never rejecting it on the void', async () => {
    const { tx, sets, inserts } = lockedTx([
      [{ id: 'line-1', kind: 'deletion', deletionChargeId: 'dc-1' }],
      [{ id: 'dc-1', clientId: 'client-1', status: 'invoiced', invoiceLineItemId: 'line-1', creditLineItemId: null, reinsertionFlaggedAt: NOW }],
    ]);
    await releaseChargesForVoidedInvoice(tx as never, 'inv-1', NOW, { actorUserId: 'staff-1', ipAddress: '1.2.3.4' });
    // The flag is not cleared, so drafts keep excluding the charge until staff confirm or dismiss.
    expect(sets).toEqual([{ status: 'verified', invoiceLineItemId: null, updatedAt: NOW }]);
    expect(inserts.map((row) => row.action)).toEqual(['deletion_charge_released']);
    expect(JSON.parse(inserts[0].details as string)).toMatchObject({ deletion_charge_id: 'dc-1', to: 'verified', reinsertion_flagged: true });
  });

  it('settles the open credit of a reversed charge with the voided invoice refund', async () => {
    const { tx, sets, inserts } = lockedTx([
      [{ id: 'line-1', kind: 'deletion', deletionChargeId: 'dc-1' }],
      [{ id: 'dc-1', clientId: 'client-1', status: 'reversed', invoiceLineItemId: 'line-1', creditLineItemId: null, refundPaymentId: null }],
      [{ id: 'refund-7' }],
    ]);
    await releaseChargesForVoidedInvoice(tx as never, 'inv-1', NOW, { actorUserId: 'staff-1', ipAddress: '1.2.3.4' });
    expect(sets).toEqual([{ refundPaymentId: 'refund-7', updatedAt: NOW }]);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ action: 'reinsertion_credit_settled_by_refund', invoiceId: 'inv-1', performedById: 'staff-1', ipAddress: '1.2.3.4' });
    expect(JSON.parse(inserts[0].details as string)).toMatchObject({ deletion_charge_id: 'dc-1', refund_payment_id: 'refund-7', reason: 'invoice_voided' });
  });

  it('refuses (rolls back) settling a reversed charge whose credit is already on another invoice', async () => {
    const { tx, sets } = lockedTx([
      [{ id: 'line-1', kind: 'deletion', deletionChargeId: 'dc-1' }],
      [{ id: 'dc-1', clientId: 'client-1', status: 'reversed', invoiceLineItemId: 'line-1', creditLineItemId: 'credit-line-9', refundPaymentId: null }],
      [{ id: 'refund-7' }],
    ]);
    await expect(releaseChargesForVoidedInvoice(tx as never, 'inv-1', NOW)).rejects.toThrow(/credited on another invoice/);
    expect(sets).toEqual([]);
  });

  it('rolls the void back when a reversed charge has no refund to settle it', async () => {
    const { tx } = lockedTx([
      [{ id: 'line-1', kind: 'deletion', deletionChargeId: 'dc-1' }],
      [{ id: 'dc-1', clientId: 'client-1', status: 'reversed', invoiceLineItemId: 'line-1', creditLineItemId: null, refundPaymentId: null }],
      [],
    ]);
    await expect(releaseChargesForVoidedInvoice(tx as never, 'inv-1', NOW)).rejects.toThrow(/no refund/);
  });

  it('rolls the void back when a locked charge does not update', async () => {
    const { tx } = lockedTx([
      [{ id: 'line-1', kind: 'deletion', deletionChargeId: 'dc-1' }],
      [{ id: 'dc-1', clientId: 'client-1', status: 'invoiced', invoiceLineItemId: 'line-1', creditLineItemId: null, reinsertionFlaggedAt: null }],
    ], []);
    await expect(releaseChargesForVoidedInvoice(tx as never, 'inv-1', NOW)).rejects.toThrow(/could not release/);
  });

  it('leaves charges bound to another line, or no longer billable, untouched', async () => {
    const { tx, sets, inserts } = lockedTx([
      [
        { id: 'line-1', kind: 'deletion', deletionChargeId: 'dc-1' },
        { id: 'line-2', kind: 'deletion', deletionChargeId: 'dc-2' },
      ],
      [{ id: 'dc-1', clientId: 'client-1', status: 'invoiced', invoiceLineItemId: 'other-line', creditLineItemId: null }],
      [{ id: 'dc-2', clientId: 'client-1', status: 'reversed', invoiceLineItemId: 'line-2', creditLineItemId: null, refundPaymentId: 'refund-1' }],
    ]);
    await releaseChargesForVoidedInvoice(tx as never, 'inv-1', NOW);
    expect(sets).toEqual([]);
    expect(inserts).toEqual([]);
  });
});

describe('settleCreditsForRefundedInvoice', () => {
  beforeEach(() => vi.clearAllMocks());

  it('settles every open reversed charge the fully refunded invoice billed, and nothing else', async () => {
    const { tx, sets, inserts } = lockedTx([
      [
        { id: 'line-1', deletionChargeId: 'dc-1' },
        { id: 'line-2', deletionChargeId: 'dc-2' },
        { id: 'line-3', deletionChargeId: 'dc-3' },
      ],
      [{ id: 'dc-1', clientId: 'client-1', status: 'reversed', invoiceLineItemId: 'line-1', creditLineItemId: null, refundPaymentId: null }],
      [{ id: 'dc-2', clientId: 'client-1', status: 'invoiced', invoiceLineItemId: 'line-2', creditLineItemId: null, refundPaymentId: null }],
      [{ id: 'dc-3', clientId: 'client-1', status: 'reversed', invoiceLineItemId: 'line-3', creditLineItemId: null, refundPaymentId: 'refund-0' }],
    ]);
    await settleCreditsForRefundedInvoice(tx as never, 'inv-1', 'refund-7', NOW, { actorUserId: 'staff-1', ipAddress: '1.2.3.4' });
    expect(sets).toEqual([{ refundPaymentId: 'refund-7', updatedAt: NOW }]);
    expect(inserts).toHaveLength(1);
    expect(JSON.parse(inserts[0].details as string)).toMatchObject({ deletion_charge_id: 'dc-1', refund_payment_id: 'refund-7', reason: 'invoice_refunded' });
    expect(inserts[0]).toMatchObject({ performedById: 'staff-1', ipAddress: '1.2.3.4' });
  });
});

describe('charge lock order', () => {
  const lockChain = (tx: { select: ReturnType<typeof vi.fn> }, index: number) => tx.select.mock.results[index].value as Record<string, ReturnType<typeof vi.fn>>;

  it('release pre-locks every charge in id order before touching any', async () => {
    const { tx } = lockedTx([
      [{ id: 'line-1', kind: 'deletion', deletionChargeId: 'dc-9' }, { id: 'line-2', kind: 'deletion', deletionChargeId: 'dc-1' }],
      [{ id: 'dc-9', clientId: 'c', status: 'verified', invoiceLineItemId: 'line-1', creditLineItemId: null }],
      [{ id: 'dc-1', clientId: 'c', status: 'verified', invoiceLineItemId: 'line-2', creditLineItemId: null }],
    ]);
    await releaseChargesForVoidedInvoice(tx as never, 'inv-1', NOW);
    const prelock = lockChain(tx, 1);
    expect(prelock.orderBy).toHaveBeenCalled();
    expect(prelock.for).toHaveBeenCalledWith('update');
    expect(tx.select).toHaveBeenCalledTimes(4);
  });

  it('refund settlement pre-locks charges in id order', async () => {
    const { tx } = lockedTx([[{ id: 'line-1', deletionChargeId: 'dc-2' }], []]);
    await settleCreditsForRefundedInvoice(tx as never, 'inv-1', 'refund-1', NOW);
    const prelock = lockChain(tx, 1);
    expect(prelock.orderBy).toHaveBeenCalled();
    expect(prelock.for).toHaveBeenCalledWith('update');
  });
});
