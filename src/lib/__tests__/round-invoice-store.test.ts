import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

vi.mock('@/db/client', () => ({ db: { select: vi.fn(), transaction: vi.fn() } }));

import { releaseChargesForVoidedInvoice } from '@/lib/round-invoice-store';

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

describe('releaseChargesForVoidedInvoice', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns an invoiced charge to verified and unbinds it from the line', async () => {
    const { tx, sets, inserts } = recordingTx([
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
    const { tx, sets } = recordingTx([
      [{ id: 'line-1', kind: 'deletion', deletionChargeId: 'dc-1' }],
      [{ id: 'dc-1', clientId: 'client-1', status: 'verified', invoiceLineItemId: 'line-1', creditLineItemId: null }],
    ]);
    await releaseChargesForVoidedInvoice(tx as never, 'inv-1', NOW);
    expect(sets).toEqual([{ status: 'verified', invoiceLineItemId: null, updatedAt: NOW }]);
  });

  it('reopens an applied reinsertion credit', async () => {
    const { tx, sets, inserts } = recordingTx([
      [{ id: 'line-2', kind: 'reinsertion_credit', deletionChargeId: 'dc-9' }],
      [{ id: 'dc-9', clientId: 'client-1', status: 'reversed', invoiceLineItemId: 'old-line', creditLineItemId: 'line-2' }],
    ]);
    await releaseChargesForVoidedInvoice(tx as never, 'inv-1', NOW);
    expect(sets).toEqual([{ creditLineItemId: null, updatedAt: NOW }]);
    expect(inserts[0]).toMatchObject({ action: 'reinsertion_credit_released' });
  });

  it('rejects a reinsertion-flagged charge as reinserted, via verified, with an audit row per step', async () => {
    const { tx, sets, inserts } = recordingTx([
      [{ id: 'line-1', kind: 'deletion', deletionChargeId: 'dc-1' }],
      [{ id: 'dc-1', clientId: 'client-1', status: 'invoiced', invoiceLineItemId: 'line-1', creditLineItemId: null, reinsertionFlaggedAt: NOW }],
    ]);
    await releaseChargesForVoidedInvoice(tx as never, 'inv-1', NOW, { actorUserId: 'staff-1', ipAddress: '1.2.3.4' });
    expect(sets).toEqual([
      { status: 'verified', invoiceLineItemId: null, updatedAt: NOW },
      { status: 'rejected', rejectedById: 'staff-1', rejectionReason: 'reinserted', updatedAt: NOW },
    ]);
    expect(inserts.map((row) => row.action)).toEqual(['deletion_charge_released', 'deletion_charge_rejected']);
    expect(JSON.parse(inserts[1].details as string)).toMatchObject({ deletion_charge_id: 'dc-1', from: 'verified', to: 'rejected', reason: 'reinserted' });
    expect(inserts[1]).toMatchObject({ performedById: 'staff-1', ipAddress: '1.2.3.4' });
  });

  it('rolls the void back when a locked charge does not update', async () => {
    const { tx } = recordingTx([
      [{ id: 'line-1', kind: 'deletion', deletionChargeId: 'dc-1' }],
      [{ id: 'dc-1', clientId: 'client-1', status: 'invoiced', invoiceLineItemId: 'line-1', creditLineItemId: null, reinsertionFlaggedAt: null }],
    ], []);
    await expect(releaseChargesForVoidedInvoice(tx as never, 'inv-1', NOW)).rejects.toThrow(/could not release/);
  });

  it('leaves charges bound to another line, or no longer billable, untouched', async () => {
    const { tx, sets, inserts } = recordingTx([
      [
        { id: 'line-1', kind: 'deletion', deletionChargeId: 'dc-1' },
        { id: 'line-2', kind: 'deletion', deletionChargeId: 'dc-2' },
      ],
      [{ id: 'dc-1', clientId: 'client-1', status: 'invoiced', invoiceLineItemId: 'other-line', creditLineItemId: null }],
      [{ id: 'dc-2', clientId: 'client-1', status: 'reversed', invoiceLineItemId: 'line-2', creditLineItemId: null }],
    ]);
    await releaseChargesForVoidedInvoice(tx as never, 'inv-1', NOW);
    expect(sets).toEqual([]);
    expect(inserts).toEqual([]);
  });
});
