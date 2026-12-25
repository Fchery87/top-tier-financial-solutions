import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const eqSpy = vi.hoisted(() => vi.fn());
vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return { ...actual, eq: (...args: Parameters<typeof actual.eq>) => { eqSpy(...args); return actual.eq(...args); } };
});
vi.mock('@/db/client', () => ({ db: dbMock }));
// Stand-in for the real helpers: a stored 'enc:' marker decrypts to plaintext.
const unwrap = (data: Record<string, unknown>) => ({ ...data, creditorName: typeof data.creditorName === 'string' ? data.creditorName.replace(/^enc:/, '') : data.creditorName });
vi.mock('@/lib/db-encryption', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db-encryption')>()),
  decryptCreditAccountData: unwrap,
  decryptNegativeItemData: unwrap,
}));

const item = { id: 'n1', clientId: 'c1', creditReportId: 'r1', creditAccountId: 'a1', creditorName: 'enc:MIDLND', originalCreditor: null, amount: 1200, disposition: 'disputable' };
const account = { id: 'a1', clientId: 'c1', creditReportId: 'r1', creditorName: 'enc:MIDLND', accountNumber: '****1234', balance: 1200 };
const correction = (o: Record<string, unknown> = {}) => ({
  id: 'k1', targetKind: 'negative_item', targetId: 'n1', field: 'creditor_name', originalValue: 'MIDLND', correctedValue: 'Midland Funding',
  reason: 'Parser misread', createdById: 'u1', createdAt: new Date('2026-12-01T00:00:00Z'), supersededAt: null, ...o,
});

const dispositionFilters = () => eqSpy.mock.calls.filter((call) => call[1] === 'disputable');

describe('loadEffectiveNegativeItems', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns the corrected value and lists the corrected field', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([item])).mockReturnValueOnce(queryChain([correction()]));
    const { loadEffectiveNegativeItems } = await import('@/lib/report-view/effective-items');
    const [row] = await loadEffectiveNegativeItems({ clientId: 'c1' });
    expect(row).toMatchObject({ id: 'n1', creditorName: 'Midland Funding', amount: 1200, correctedFields: ['creditor_name'] });
  });

  it('returns a row without corrections as parsed (decrypted) with no corrected fields', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([item])).mockReturnValueOnce(queryChain([]));
    const { loadEffectiveNegativeItems } = await import('@/lib/report-view/effective-items');
    const [row] = await loadEffectiveNegativeItems({ ids: ['n1'] });
    expect(row).toMatchObject({ creditorName: 'MIDLND', correctedFields: [] });
  });

  it('ignores a correction aimed at an account with the same id space', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([item])).mockReturnValueOnce(queryChain([correction({ targetKind: 'credit_account' })]));
    const { loadEffectiveNegativeItems } = await import('@/lib/report-view/effective-items');
    const [row] = await loadEffectiveNegativeItems({ ids: ['n1'] });
    expect(row).toMatchObject({ creditorName: 'MIDLND', correctedFields: [] });
  });

  it('leaves out not_disputing items by default and includes them when asked', async () => {
    dbMock.select.mockReturnValue(queryChain([]));
    const { loadEffectiveNegativeItems } = await import('@/lib/report-view/effective-items');
    await loadEffectiveNegativeItems({ clientId: 'c1' });
    expect(dispositionFilters()).toHaveLength(1);
    eqSpy.mockClear();
    await loadEffectiveNegativeItems({ clientId: 'c1' }, { includeNotDisputing: true });
    expect(dispositionFilters()).toHaveLength(0);
  });

  it('returns [] for an empty id list without querying', async () => {
    const { loadEffectiveNegativeItems } = await import('@/lib/report-view/effective-items');
    await expect(loadEffectiveNegativeItems({ ids: [] })).resolves.toEqual([]);
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('skips the corrections query when no item matches', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    const { loadEffectiveNegativeItems } = await import('@/lib/report-view/effective-items');
    await expect(loadEffectiveNegativeItems({ clientId: 'c1' })).resolves.toEqual([]);
    expect(dbMock.select).toHaveBeenCalledTimes(1);
  });
});

describe('loadEffectiveNegativeItemsWithAccounts', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('attaches the linked account with its own corrections, in one corrections query', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([item]))
      .mockReturnValueOnce(queryChain([account]))
      .mockReturnValueOnce(queryChain([correction({ id: 'k2', targetKind: 'credit_account', targetId: 'a1', field: 'account_number', originalValue: '****1234', correctedValue: '****9876' })]));
    const { loadEffectiveNegativeItemsWithAccounts } = await import('@/lib/report-view/effective-items');
    const [row] = await loadEffectiveNegativeItemsWithAccounts({ ids: ['n1'] });
    expect(row).toMatchObject({ creditorName: 'MIDLND', correctedFields: [] });
    expect(row.account).toMatchObject({ creditorName: 'MIDLND', accountNumber: '****9876', correctedFields: ['account_number'] });
    expect(dbMock.select).toHaveBeenCalledTimes(3);
  });
});

describe('withLiveCorrections', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('does not add a corrected column the caller did not select', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([correction({ targetKind: 'credit_account', targetId: 'a1', field: 'date_opened', originalValue: '2020-01-01', correctedValue: '2019-05-01' })]));
    const { withLiveCorrections } = await import('@/lib/report-view/effective-items');
    const [row] = await withLiveCorrections('credit_account', [{ id: 'a1', creditorName: 'MIDLND' }]);
    expect(row).toEqual({ id: 'a1', creditorName: 'MIDLND', correctedFields: [] });
  });
});
