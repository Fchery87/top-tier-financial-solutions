import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = { creditorName: string | null; dunningNoticeDate: Date | null; letterContextSnapshot?: string | null };
// Each select() call is one query: the item-specific one first, then the combined-letter one. Each holds its pages.
const queries = vi.hoisted(() => ({ results: [] as Row[][][], calls: 0, offsets: [] as number[] }));

vi.mock('@/db/client', () => ({
  db: {
    select: () => {
      let call = 0;
      let offset = 0;
      const chain: Record<string, unknown> = {};
      for (const method of ['from', 'where', 'orderBy', 'limit']) chain[method] = () => chain;
      // A query's first page has offset 0: that is when a new query starts.
      chain.offset = (value: number) => { if (value === 0) queries.calls++; call = queries.calls - 1; offset = value; queries.offsets.push(value); return chain; };
      chain.then = (resolve: (rows: unknown) => unknown) => Promise.resolve(queries.results[call]?.[offset / 25] ?? []).then(resolve);
      return chain;
    },
  },
}));
vi.mock('@/lib/db-encryption', () => ({
  readableDecryptedValue: (value: string | null | undefined) => (typeof value === 'string' && value.trim() && value !== '[decryption-failed]' ? value : null),
  decryptDisputeData: (data: Record<string, unknown>) => data,
}));

const D = (day: number) => new Date(`2026-10-${String(day).padStart(2, '0')}T00:00:00.000Z`);
const other = (n: number): Row => ({ creditorName: `Other ${n}`, dunningNoticeDate: D(1), letterContextSnapshot: null });
const alpha = (day: number, snapshotIds?: string[]): Row => ({
  creditorName: 'Alpha Collections', dunningNoticeDate: D(day),
  letterContextSnapshot: snapshotIds ? JSON.stringify({ items: snapshotIds.map(id => ({ id })) }) : null,
});
const ask = async (creditorName = 'alpha collections') => {
  const { resolveDunningNoticeDate } = await import('@/lib/disputes/dunning-notice');
  return resolveDunningNoticeDate({ requested: undefined, clientId: 'c1', itemIds: ['item-a'], creditorName });
};

beforeEach(() => { queries.results = []; queries.calls = 0; queries.offsets = []; });

describe('resolveDunningNoticeDate', () => {
  it('pages past other recipients\' newer records to find a matching older date', async () => {
    queries.results = [[Array.from({ length: 25 }, (_, n) => other(n)), [...Array.from({ length: 4 }, (_, n) => other(100 + n)), alpha(5)]]];

    await expect(ask()).resolves.toEqual({ letter: D(5), record: D(5) });
    expect(queries.offsets).toEqual([0, 25]);
  });

  it('keeps paging past 20 full pages until the candidates run out', async () => {
    const fullPages = Array.from({ length: 21 }, (_, page) => Array.from({ length: 25 }, (_, n) => other(page * 100 + n)));
    queries.results = [[...fullPages, [alpha(5)]]];

    await expect(ask()).resolves.toEqual({ letter: D(5), record: D(5) });
    expect(queries.offsets.at(-1)).toBe(21 * 25);
  });

  it('reuses nothing from another recipient', async () => {
    queries.results = [[Array.from({ length: 3 }, (_, n) => other(n))], [[other(9)]]];

    await expect(ask()).resolves.toEqual({ letter: null, record: undefined });
  });

  it('uses the item-specific date even when a newer combined letter for other items of the same creditor exists', async () => {
    queries.results = [[[alpha(5)]], [[alpha(20, ['item-b', 'item-c'])]]];

    await expect(ask()).resolves.toEqual({ letter: D(5), record: D(5) });
  });

  it('reuses a combined letter\'s date when that letter covers the item', async () => {
    queries.results = [[[]], [[alpha(20, ['item-b', 'item-c']), alpha(12, ['item-a', 'item-b'])]]];

    await expect(ask()).resolves.toEqual({ letter: D(12), record: D(12) });
  });

  it('never reuses a legacy combined record that recorded no item ids', async () => {
    queries.results = [[[]], [[alpha(20), alpha(15, [])]]];

    await expect(ask()).resolves.toEqual({ letter: null, record: undefined });
  });

  it('lets an explicit date or null take precedence without reading records', async () => {
    const { resolveDunningNoticeDate } = await import('@/lib/disputes/dunning-notice');
    await expect(resolveDunningNoticeDate({ requested: null, clientId: 'c1', itemIds: ['item-a'], creditorName: 'Alpha Collections' })).resolves.toEqual({ letter: null, record: null });
    expect(queries.calls).toBe(0);
  });
});
