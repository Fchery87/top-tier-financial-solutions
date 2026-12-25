import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
const unwrap = (data: Record<string, unknown>) => ({ ...data, creditorName: typeof data.creditorName === 'string' ? data.creditorName.replace(/^enc:/, '') : data.creditorName });
vi.mock('@/lib/db-encryption', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db-encryption')>()),
  decryptCreditAccountData: unwrap,
  decryptNegativeItemData: unwrap,
  readableCreditorName: (value: string | null | undefined) => value?.replace(/^enc:/, '') ?? null,
}));

describe('loadComparableTradelines', () => {
  it('marks remarks that cannot be read instead of reading them as no remarks', async () => {
    const unreadable = `v3:retired_key:${'c'.repeat(24)}:${'d'.repeat(32)}:${'e'.repeat(32)}`;
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'r1', bureau: 'combined', reportDate: new Date('2026-11-01'), createdAt: null }]))
      .mockReturnValueOnce(queryChain([{ id: 'a1', creditorName: 'Bank', remarks: unreadable }, { id: 'a2', creditorName: 'Bank', remarks: null }]))
      .mockReturnValueOnce(queryChain([]));
    const { loadComparableTradelines } = await import('@/lib/cross-bureau-loader');
    const rows = await loadComparableTradelines('c1', 'r1');
    expect(rows[0]).toMatchObject({ remarks: null, remarksUnreadable: true });
    expect(rows[1].remarksUnreadable).toBeUndefined();
  });

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns effective account values so letter findings see staff corrections', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'r1', bureau: 'combined', reportDate: new Date('2026-11-01'), createdAt: null }]))
      .mockReturnValueOnce(queryChain([{ id: 'a1', creditReportId: 'r1', bureau: 'experian', creditorName: 'enc:MIDLND', originalCreditor: 'enc:FIRST BANK', dateOfFirstDelinquency: new Date('2019-03-01T00:00:00Z') }]))
      .mockReturnValueOnce(queryChain([{
        id: 'k1', targetKind: 'credit_account', targetId: 'a1', field: 'date_of_first_delinquency', originalValue: '2019-03-01', correctedValue: '2018-01-01',
        reason: 'Parser misread', createdById: 'u1', createdAt: new Date('2026-12-01T00:00:00Z'), supersededAt: null,
      }]));
    const { loadComparableTradelines } = await import('@/lib/cross-bureau-loader');
    const [row] = await loadComparableTradelines('c1', 'r1');
    expect(row).toEqual({ id: 'a1', creditReportId: 'r1', bureau: 'experian', creditorName: 'MIDLND', originalCreditor: 'FIRST BANK', dateOfFirstDelinquency: new Date('2018-01-01T00:00:00Z') });
  });
});
