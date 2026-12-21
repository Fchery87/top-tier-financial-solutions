import { beforeEach, describe, expect, it, vi } from 'vitest';

const pages = vi.hoisted(() => ({ rows: [] as Array<Array<{ creditorName: string | null; dunningNoticeDate: Date | null }>>, offsets: [] as number[] }));

vi.mock('@/db/client', () => ({
  db: {
    select: () => {
      let offset = 0;
      const chain: Record<string, unknown> = {};
      for (const method of ['from', 'where', 'orderBy', 'limit']) chain[method] = () => chain;
      chain.offset = (value: number) => { offset = value; pages.offsets.push(value); return chain; };
      chain.then = (resolve: (rows: unknown) => unknown) => Promise.resolve(pages.rows[offset / 25] ?? []).then(resolve);
      return chain;
    },
  },
}));
vi.mock('@/lib/db-encryption', () => ({
  readableDecryptedValue: (value: string | null | undefined) => (typeof value === 'string' && value.trim() && value !== '[decryption-failed]' ? value : null),
  decryptDisputeData: (data: Record<string, unknown>) => data,
}));

const other = (n: number) => ({ creditorName: `Other ${n}`, dunningNoticeDate: new Date('2026-09-01T00:00:00.000Z') });
const MATCH = { creditorName: 'Alpha Collections', dunningNoticeDate: new Date('2026-08-01T00:00:00.000Z') };
const ask = async (creditorName = 'alpha collections') => {
  const { resolveDunningNoticeDate } = await import('@/lib/disputes/dunning-notice');
  return resolveDunningNoticeDate({ requested: undefined, clientId: 'c1', itemIds: ['i-1'], creditorName });
};

beforeEach(() => { pages.rows = []; pages.offsets = []; });

describe('resolveDunningNoticeDate', () => {
  it('pages past other recipients\' newer records to find a matching older date', async () => {
    pages.rows = [Array.from({ length: 25 }, (_, n) => other(n)), [...Array.from({ length: 4 }, (_, n) => other(100 + n)), MATCH]];

    await expect(ask()).resolves.toEqual({ letter: MATCH.dunningNoticeDate, record: MATCH.dunningNoticeDate });
    expect(pages.offsets).toEqual([0, 25]);
  });

  it('stops when the candidates run out and reuses nothing from another recipient', async () => {
    pages.rows = [Array.from({ length: 3 }, (_, n) => other(n))];

    await expect(ask()).resolves.toEqual({ letter: null, record: undefined });
    expect(pages.offsets).toEqual([0]);
  });

  it('lets an explicit date or null take precedence without reading records', async () => {
    const { resolveDunningNoticeDate } = await import('@/lib/disputes/dunning-notice');
    await expect(resolveDunningNoticeDate({ requested: null, clientId: 'c1', itemIds: ['i-1'], creditorName: 'Alpha Collections' })).resolves.toEqual({ letter: null, record: null });
    expect(pages.offsets).toEqual([]);
  });
});
