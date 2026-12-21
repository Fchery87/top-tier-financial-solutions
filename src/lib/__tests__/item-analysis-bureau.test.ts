import { beforeEach, describe, expect, it, vi } from 'vitest';

const loadItems = vi.hoisted(() => vi.fn());
const loadSiblings = vi.hoisted(() => vi.fn());
vi.mock('@/lib/report-view/effective-items', () => ({
  loadEffectiveNegativeItemsWithAccounts: loadItems,
  loadEffectiveCreditAccountsByTradelineKey: loadSiblings,
}));
vi.mock('@/lib/letter-consumer-identity', () => ({ loadClientResidenceState: vi.fn(async () => null) }));

const account = (o: Record<string, unknown>) => ({
  id: 'acc', bureau: 'experian', tradelineKey: 'r1:t1', accountStatus: 'open', paymentStatus: 'current', accountType: 'credit_card',
  balance: 0, creditLimit: null, highCredit: null, pastDueAmount: null, paymentHistoryGrid: null, dateOpened: null, remarks: null,
  monthlyPayment: null, dateOfLastPayment: null, correctedFields: [], ...o,
});
const item = (o: Record<string, unknown>) => ({
  id: 'i1', clientId: 'c1', creditorName: 'Midland Credit', originalCreditor: null, itemType: 'collection', amount: 90000, dateReported: new Date('2026-01-01'),
  dateOfFirstDelinquency: null, bureauStatedRemovalDate: null, dateOfLastActivity: null, bureau: 'combined', riskSeverity: 'medium',
  onTransunion: false, onExperian: false, onEquifax: false, correctedFields: [], account: null, ...o,
});
const run = async (bureau: string) => {
  const { analyzeItemsForBureau } = await import('@/lib/disputes/item-analysis');
  return analyzeItemsForBureau({ clientId: 'c1', itemIds: ['i1'], bureau, round: 1 });
};

beforeEach(() => { vi.clearAllMocks(); loadSiblings.mockResolvedValue([]); });

describe('analyzeItemsForBureau presence', () => {
  it('keeps a TransUnion-only collection from a combined report out of an Experian letter', async () => {
    loadItems.mockResolvedValue([item({ onTransunion: true })]);
    await expect(run('experian')).resolves.toEqual([]);
    await expect(run('transunion')).resolves.toHaveLength(1);
  });

  it('falls back to the legacy bureau column only when presence is unknown', async () => {
    loadItems.mockResolvedValue([item({})]);
    await expect(run('experian')).resolves.toHaveLength(1);
    await expect(run('equifax')).resolves.toHaveLength(1);
  });

  it('never overrides an explicit staff correction of presence', async () => {
    loadItems.mockResolvedValue([item({ onExperian: false, correctedFields: ['on_experian'] })]);
    await expect(run('experian')).resolves.toEqual([]);
  });
});

describe('analyzeItemsForBureau a single corrected presence flag', () => {
  it('keeps an item with no presence evidence in the one bureau staff set, and drops it from the others', async () => {
    loadItems.mockResolvedValue([item({ bureau: 'combined', onExperian: true, correctedFields: ['on_experian'] })]);
    await expect(run('experian')).resolves.toHaveLength(1);
    await expect(run('transunion')).resolves.toEqual([]);
    await expect(run('equifax')).resolves.toEqual([]);
  });
});

describe('analyzeItemsForBureau account fields', () => {
  it('uses the requested bureau\'s sibling account instead of another bureau\'s row', async () => {
    const tuRow = account({ id: 'acc-tu', bureau: 'transunion', accountStatus: 'paid', balance: 100 });
    const exRow = account({ id: 'acc-ex', bureau: 'experian', accountStatus: 'open', balance: 0 });
    loadItems.mockResolvedValue([item({ itemType: 'late_payment', amount: 0, onTransunion: true, onExperian: true, account: tuRow })]);
    loadSiblings.mockResolvedValue([tuRow, exRow]);

    const [analysis] = await run('experian');

    expect(loadSiblings).toHaveBeenCalledWith('c1', ['r1:t1']);
    expect(analysis.metro2Violations).toEqual([]);
    expect(analysis.analysisNotes).not.toMatch(/paid/i);
  });

  it('uses no account fields when the other bureau\'s row has no sibling for this bureau', async () => {
    const tuRow = account({ id: 'acc-tu', bureau: 'transunion', accountStatus: 'paid', paymentStatus: 'current', balance: 50000 });
    loadItems.mockResolvedValue([item({ itemType: 'late_payment', amount: 0, onTransunion: true, onExperian: true, account: tuRow })]);
    loadSiblings.mockResolvedValue([tuRow]);

    const [analysis] = await run('experian');

    expect(analysis.metro2Violations).toEqual([]);
  });
  it('swaps a legacy unknown-bureau row for the requested bureau\'s sibling when one exists', async () => {
    const legacyRow = account({ id: 'acc-legacy', bureau: null, accountStatus: 'paid', balance: 100 });
    const exRow = account({ id: 'acc-ex', bureau: 'experian', accountStatus: 'open', balance: 0 });
    loadItems.mockResolvedValue([item({ itemType: 'late_payment', amount: 0, onTransunion: true, onExperian: true, account: legacyRow })]);
    loadSiblings.mockResolvedValue([legacyRow, exRow]);

    const [analysis] = await run('experian');

    expect(loadSiblings).toHaveBeenCalledWith('c1', ['r1:t1']);
    expect(analysis.metro2Violations).toEqual([]);
    expect(analysis.analysisNotes).not.toMatch(/paid/i);
  });

  it('keeps a legacy unknown-bureau row when the requested bureau has no sibling', async () => {
    const legacyRow = account({ id: 'acc-legacy', bureau: null, accountStatus: 'paid', balance: 100 });
    loadItems.mockResolvedValue([item({ itemType: 'late_payment', amount: 0, onExperian: true, account: legacyRow })]);
    loadSiblings.mockResolvedValue([legacyRow]);

    const [analysis] = await run('experian');

    expect(analysis.metro2Violations.length).toBeGreaterThan(0);
  });
});
