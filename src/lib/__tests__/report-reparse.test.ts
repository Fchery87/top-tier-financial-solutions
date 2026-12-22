import { describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { creditAccounts, disputeCycles, disputes, negativeItems } from '@/db/schema';
import { beginReparse, ReparseConflict } from '@/lib/report-reparse';

/** A transaction holding one parsed item that the new parse no longer lists, and the client's disputes. */
function txWith(snapshot: string | null) {
  const rows = (table: unknown, fields: Record<string, unknown> | undefined) => {
    if (table === creditAccounts || table === disputeCycles) return [];
    if (table === negativeItems) return [{ id: 'item-1', creditorName: 'Acme', disposition: 'disputable' }];
    // Only the combined letter's snapshot cites the item: its dispute row names no item itself.
    if (table === disputes && fields && 'snapshot' in fields) return [{ snapshot }];
    return [];
  };
  const tx = {
    select: vi.fn((fields?: Record<string, unknown>) => ({ from: (table: unknown) => queryChain(rows(table, fields)) })),
    delete: vi.fn(() => queryChain([])),
  };
  return tx;
}

const finish = async (tx: ReturnType<typeof txWith>) => (await beginReparse(tx as never, 'report-1', 'client-1')).finish();

describe('re-parse and combined letters', () => {
  it('does not delete an item cited only by a combined letter\'s snapshot', async () => {
    const tx = txWith(JSON.stringify({ items: [{ id: 'item-9' }, { id: 'item-1' }] }));
    await expect(finish(tx)).rejects.toBeInstanceOf(ReparseConflict);
    expect(tx.delete).not.toHaveBeenCalled();
  });

  it.each([JSON.stringify({ items: [{ id: 'item-9' }] }), null, 'not json'])('deletes an item no snapshot cites (%s)', async (snapshot) => {
    const tx = txWith(snapshot);
    await finish(tx);
    expect(tx.delete).toHaveBeenCalledWith(negativeItems);
  });
});
