import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
const pricesMock = vi.hoisted(() => vi.fn());
const neSpy = vi.hoisted(() => vi.fn());
vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return { ...actual, ne: (...args: Parameters<typeof actual.ne>) => { neSpy(...args); return actual.ne(...args); } };
});
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/client-fee-terms-store', () => ({ loadLockedPrices: pricesMock }));

const now = new Date('2024-06-01');
const input = { engagementId: 'e1', clientId: 'c1', actorUserId: 'u1', ipAddress: '1.2.3.4', now };
const account = {
  id: 'a1', bureau: 'experian', creditorName: 'MIDLAND', originalCreditor: null, accountNumber: '****1234', accountType: 'collection',
  accountStatus: 'collection', paymentStatus: null, dateOpened: new Date('2021-03-15'), balance: 100, tradelineKey: null,
};
const engagement = [{ id: 'e1', clientId: 'c1', serviceType: 'credit_restoration' }];
const item = { id: 'n1', itemType: 'collection', creditAccountId: 'a1', itemBureau: null, source: 'parsed', onTransunion: false, onExperian: true, onEquifax: false };
const candidateRows = [{ disputeId: 'd1', round: 1, bureau: 'experian', negativeItemId: 'n1', itemType: 'collection', creditAccountId: 'a1', sentAt: new Date('2024-01-15'), baselineReportId: 'r1', baselineVersion: '1', baselineReportDate: new Date('2024-01-01') }];

/** Selects: engagement, disputes, existing identities, fee terms, legacy invoices, (with two deleted disputes: every letter's candidate rows, accounts and items), candidate rows, accounts, the report's items, corrections. */
function arrange(disputeRows: unknown[], extra: unknown[][] = [], existing: unknown[] = [], invoiceRows: unknown[] = []) {
  dbMock.select
    .mockReturnValueOnce(queryChain(engagement))
    .mockReturnValueOnce(queryChain(disputeRows))
    .mockReturnValueOnce(queryChain(existing))
    .mockReturnValueOnce(queryChain([{ lockedAt: new Date('2024-01-10') }]))
    .mockReturnValueOnce(queryChain(invoiceRows));
  for (const rows of extra) dbMock.select.mockReturnValueOnce(queryChain(rows));
  dbMock.select.mockReturnValue(queryChain([{ id: 'r1', version: '1', parseStatus: 'completed' }]));
}

describe('runBackfillDetection', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    pricesMock.mockResolvedValue({ deletion: { collection: 15000, other: 10000 } });
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
  });

  it('refuses a credit audit engagement (only Credit Restoration is pay per delete)', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ ...engagement[0], serviceType: 'credit_audit' }]));
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'skipped', reason: 'not_pay_per_delete' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('refuses an engagement that belongs to another client', async () => {
    dbMock.select.mockReturnValueOnce(queryChain(engagement));
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection({ ...input, clientId: 'other' })).resolves.toEqual({ result: 'skipped', reason: 'engagement_not_found' });
  });

  it('skips a deleted dispute that has no response date', async () => {
    arrange([{ id: 'd1', responseReceivedAt: null }]);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 0, skipped: [{ disputeId: 'd1', reason: 'no_response_date' }] });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('reports a baseline held for review as baseline_report_under_review, not as an unchecked item', async () => {
    const held = [{ ...candidateRows[0], baselineReviewStatus: 'rejected', baselineRawData: '{"ingestionPending":true}' }];
    arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-10') }], [held, held]);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 0, skipped: [{ disputeId: 'd1', reason: 'baseline_report_under_review' }] });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('reports a sent-status dispute with no send date as missing_send_date, never a charge', async () => {
    const unsent = [{ ...candidateRows[0], sentAt: null, baselineReviewStatus: 'approved', baselineRawData: '{}' }];
    arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-10') }], [unsent, unsent, unsent]);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 0, skipped: [{ disputeId: 'd1', reason: 'missing_send_date' }] });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('keeps baseline_report_under_review for a held baseline even when the send date is also missing', async () => {
    const held = [{ ...candidateRows[0], sentAt: null, baselineReviewStatus: 'rejected', baselineRawData: '{"ingestionPending":true}' }];
    arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-10') }], [held, held]);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 0, skipped: [{ disputeId: 'd1', reason: 'baseline_report_under_review' }] });
  });

  it('stores encrypted typeChoices on backfill when an account has 2+ negative item types at the bureau, even alongside legacy invoices', async () => {
    const legacyInvoice = { id: 'i1', invoiceNumber: 'INV-1', disputeRound: null, status: 'paid', issuedAt: new Date('2024-02-01'), createdAt: new Date('2024-01-20') };
    pricesMock.mockResolvedValue({ deletion: { collection: 15000, charge_off: 22000, other: 10000 } });
    arrange(
      [{ id: 'd1', responseReceivedAt: new Date('2024-03-10') }],
      [candidateRows, [account], [item, { ...item, id: 'n2', itemType: 'charge_off' }], [], []],
      [],
      [legacyInvoice],
    );
    const insert = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(insert);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 1, skipped: [] });
    const { readableMatchSignals } = await import('@/lib/db-encryption');
    const written = insert.values.mock.calls[0][0];
    expect(JSON.parse(readableMatchSignals(written.matchSignals)!)).toMatchObject({
      reason: 'backfill_without_report',
      legacyInvoiceNumbers: ['INV-1'],
      typeChoices: [
        { itemType: 'collection', amountCents: 15000 },
        { itemType: 'charge_off', amountCents: 22000 },
      ],
    });
  });

  it('creates a needs_review charge without proof when no approved report follows the response', async () => {
    arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-10') }], [candidateRows, [account], [item], [], []]);
    const insert = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(insert);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 1, skipped: [] });
    const { readableMatchSignals } = await import('@/lib/db-encryption');
    const writes = insert.values.mock.calls.map((call) => call[0]);
    expect(writes[0]).toMatchObject({ status: 'needs_review', proofKind: 'bureau_letter', proofReportId: null, amountCents: 15000, disputeId: 'd1' });
    expect(writes[0].matchSignals).not.toContain('backfill_without_report');
    expect(JSON.parse(readableMatchSignals(writes[0].matchSignals)!)).toMatchObject({ reason: 'backfill_without_report', source: 'backfill' });
    expect(writes[1]).toMatchObject({ performedById: 'u1', ipAddress: '1.2.3.4' });
  });

  it.each([
    ['the earliest letter sent, even when its round is later', '2024-01-20', 'd2'],
    ['a letter sent after the fee terms over an earlier one', '2024-01-05', 'd1'],
  ])('charges %s', async (_name, secondSentAt, expected) => {
    const sent = { d1: new Date('2024-02-20'), d2: new Date(secondSentAt) };
    const response = new Date('2024-03-10');
    const row = (id: 'd1' | 'd2', round: number) => ({ id, round, sentAt: sent[id], responseReceivedAt: response });
    const load = (id: 'd1' | 'd2') => [[{ ...candidateRows[0], disputeId: id, sentAt: sent[id] }], [account], [item], []];
    const [first, second] = expected === 'd2' ? (['d2', 'd1'] as const) : (['d1', 'd2'] as const);
    const every = (['d1', 'd2'] as const).map((id) => ({ ...candidateRows[0], disputeId: id, sentAt: sent[id], outcome: 'deleted', responseReceivedAt: response }));
    // One newest-report lookup is cached after the first letter.
    arrange([row('d1', 1), row('d2', 2)], [every, [account], [item], ...load(first), [], ...load(second)]);
    const insert = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(insert);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 1, skipped: [{ disputeId: second, reason: 'already_charged' }] });
    expect(insert.values.mock.calls[0][0]).toMatchObject({ disputeId: expected });
  });

  it('charges the earlier letter when the later one went out after the removal, though the earlier predates the fee terms', async () => {
    const letters = [
      { id: 'd1', round: 1, sentAt: new Date('2024-01-05'), responseReceivedAt: new Date('2024-02-10') },
      { id: 'd2', round: 2, sentAt: new Date('2024-02-20'), responseReceivedAt: new Date('2024-03-10') },
    ];
    const rows = letters.map((letter) => ({ ...candidateRows[0], disputeId: letter.id, round: letter.round, sentAt: letter.sentAt, responseReceivedAt: letter.responseReceivedAt, outcome: 'deleted' }));
    // The later letter is taken first and needs no report lookup.
    arrange(letters, [rows, [account], [item], [rows[1]], [account], [item], [], [rows[0]], [account], [item], [], []]);
    const insert = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(insert);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 1, skipped: [{ disputeId: 'd2', reason: 'removed_by_earlier_letter' }] });
    expect(insert.values.mock.calls[0][0]).toMatchObject({ disputeId: 'd1' });
  });

  it('charges the letter that names the account before an earlier one that only matched a look-alike', async () => {
    const lookAlike = { ...account, id: 'a2', bureau: 'transunion', creditorName: 'LVNV' };
    const items = [item, { ...item, id: 'n2', creditAccountId: 'a2', onExperian: false, onTransunion: true }];
    const response = new Date('2024-03-10');
    const letters = [{ id: 'd1', round: 1, sentAt: new Date('2024-01-15'), responseReceivedAt: response }, { id: 'd2', round: 1, sentAt: new Date('2024-01-20'), responseReceivedAt: response }];
    // d1 names the Experian account but was sent to TransUnion; d2 names the TransUnion account.
    const rows = [
      { ...candidateRows[0], bureau: 'transunion', sentAt: letters[0].sentAt, responseReceivedAt: response, outcome: 'deleted' },
      { ...candidateRows[0], disputeId: 'd2', bureau: 'transunion', negativeItemId: 'n2', creditAccountId: 'a2', sentAt: letters[1].sentAt, responseReceivedAt: response, outcome: 'deleted' },
    ];
    const accounts = [account, lookAlike];
    arrange(letters, [rows, accounts, items, [rows[0]], accounts, items, [], [rows[1]], accounts, items, [], []]);
    const insert = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(insert);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 1, skipped: [{ disputeId: 'd1', reason: 'already_charged' }] });
    expect(insert.values.mock.calls[0][0]).toMatchObject({ disputeId: 'd2' });
  });

  it('does not guess which accounts a combined letter removed when no newer report shows it', async () => {
    const second = { ...candidateRows[0], negativeItemId: 'n2', creditAccountId: 'a2' };
    arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-10') }], [[candidateRows[0], second], [account, { ...account, id: 'a2', accountNumber: '****5678' }], [item, { ...item, id: 'n2', creditAccountId: 'a2' }], [], []]);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    const skip = { disputeId: 'd1', reason: 'several_items_without_report' };
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 0, skipped: [skip, skip] });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('counts an account that could not be checked before trusting a combined letter answer', async () => {
    const lost = { ...candidateRows[0], negativeItemId: 'n2', creditAccountId: 'gone' };
    arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-10') }], [[candidateRows[0], lost], [account], [item], [], []]);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 0, skipped: [
      { disputeId: 'd1', reason: 'baseline_row_not_found' }, { disputeId: 'd1', reason: 'several_items_without_report' },
    ] });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('counts two items stored for one account once', async () => {
    const letterContextSnapshot = JSON.stringify({ items: [{ id: 'n1' }, { id: 'n1b' }] });
    arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-10'), letterContextSnapshot }], [candidateRows, [account], [item, { ...item, id: 'n1b' }], [], []]);
    dbMock.insert.mockReturnValue(queryChain([{ id: 'x' }]));
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 1, skipped: [] });
  });

  it('does not guess when the letter also listed an inquiry', async () => {
    const letterContextSnapshot = JSON.stringify({ items: [{ id: 'n1' }, { id: 'inquiry-1' }] });
    arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-10'), letterContextSnapshot }], [candidateRows, [account], [item], [], []]);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 0, skipped: [{ disputeId: 'd1', reason: 'several_items_without_report' }] });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('records a live staff correction to the baseline as evidence without matching on it', async () => {
    const correction = { id: 'k1', targetKind: 'credit_account', targetId: 'a1', field: 'account_number', originalValue: '****1234', correctedValue: '****9876', reason: 'Misread', createdById: 'u9', createdAt: new Date('2024-02-01T00:00:00Z'), supersededAt: null };
    arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-10') }], [candidateRows, [account], [item], [correction], []]);
    const insert = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(insert);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toMatchObject({ created: 1 });
    const { readableMatchSignals } = await import('@/lib/db-encryption');
    const { isCiphertextValue } = await import('@/lib/encryption');
    const charge = insert.values.mock.calls[0][0];
    expect(charge.accountNumberMasked).toContain('1234');
    // Random hex can contain "1234", so the check is that the value is encrypted, not that it lacks four digits.
    expect(isCiphertextValue(charge.matchSignals)).toBe(true);
    const signals = JSON.parse(readableMatchSignals(charge.matchSignals)!);
    expect(signals.accountNumberCompared).toBe('****1234');
    expect(signals.corrections).toEqual([{ field: 'account_number', original: '****1234', corrected: '****9876', reason: 'Misread', at: '2024-02-01T00:00:00.000Z' }]);
  });

  it('treats a report dated before the response as no confirming report', async () => {
    const older = [{ id: 'r2', bureau: 'combined', reportDate: new Date('2024-02-01') }];
    arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-10') }], [candidateRows, [account], [item], [], older, [{ ...account, id: 'p1' }]]);
    dbMock.insert.mockReturnValue(queryChain([{ id: 'x' }]));
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toMatchObject({ created: 1 });
    expect(dbMock.insert.mock.results[0].value.values.mock.calls[0][0]).toMatchObject({ proofReportId: null });
  });

  it('does not create a charge when the confirming report still shows the item', async () => {
    const newer = [{ id: 'r2', bureau: 'combined', reportDate: new Date('2024-03-01') }];
    arrange(
      [{ id: 'd1', responseReceivedAt: new Date('2024-02-10') }],
      [candidateRows, [account], [item], [], newer, [account], [{ id: 'r2', reportDate: new Date('2024-03-01') }]],
    );
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 0, skipped: [{ disputeId: 'd1', reason: 'still_present' }] });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('skips with fee_terms_not_locked instead of guessing a price', async () => {
    pricesMock.mockResolvedValue(null);
    arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-10') }], [candidateRows, [account], [item], [], []]);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 0, skipped: [{ disputeId: 'd1', reason: 'fee_terms_not_locked' }] });
  });

  it('never recreates a charge staff rejected: any existing identity, rejected included, is already_charged', async () => {
    arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-10') }], [candidateRows, [account], [item], [], []], [{ identity: 'experian|digits:1234|2021-03' }]);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 0, skipped: [{ disputeId: 'd1', reason: 'already_charged' }] });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('does not exclude rejected charges from the existing-identity lookup', async () => {
    dbMock.select.mockReturnValueOnce(queryChain(engagement)).mockReturnValueOnce(queryChain([])).mockReturnValueOnce(queryChain([])).mockReturnValueOnce(queryChain([])).mockReturnValueOnce(queryChain([]));
    neSpy.mockClear();
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await runBackfillDetection(input);
    expect(neSpy.mock.calls.filter((call) => call[1] === 'rejected')).toEqual([]);
  });

  describe('legacy invoices', () => {
    const legacyInvoice = { id: 'i1', invoiceNumber: 'INV-1', disputeRound: null, status: 'paid', issuedAt: new Date('2024-02-20'), createdAt: new Date('2024-02-01') };

    it('skips a dispute answered on or before the latest legacy invoice', async () => {
      arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-20') }], [], [], [legacyInvoice]);
      const { runBackfillDetection } = await import('@/lib/deletion-detection');
      await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 0, skipped: [{ disputeId: 'd1', reason: 'covered_by_legacy_invoice' }] });
      expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it('falls back to createdAt when the legacy invoice was never issued', async () => {
      arrange([{ id: 'd1', responseReceivedAt: new Date('2024-01-25') }], [], [], [{ ...legacyInvoice, issuedAt: null }]);
      const { runBackfillDetection } = await import('@/lib/deletion-detection');
      await expect(runBackfillDetection(input)).resolves.toMatchObject({ skipped: [{ disputeId: 'd1', reason: 'covered_by_legacy_invoice' }] });
    });

    it('treats an invoice with a legacy line as legacy even when it has a round', async () => {
      arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-05') }], [[{ invoiceId: 'i1' }]], [], [{ ...legacyInvoice, disputeRound: 1 }]);
      const { runBackfillDetection } = await import('@/lib/deletion-detection');
      await expect(runBackfillDetection(input)).resolves.toMatchObject({ skipped: [{ disputeId: 'd1', reason: 'covered_by_legacy_invoice' }] });
    });

    it('ignores void and non-legacy round invoices', async () => {
      const round = { ...legacyInvoice, id: 'i2', invoiceNumber: 'INV-2', disputeRound: 1 };
      arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-10') }], [[], candidateRows, [account], [], []], [], [round]);
      dbMock.insert.mockReturnValue(queryChain([{ id: 'x' }]));
      const { runBackfillDetection } = await import('@/lib/deletion-detection');
      const { readableMatchSignals } = await import('@/lib/db-encryption');
      const result = await runBackfillDetection(input);
      expect(result).toMatchObject({ created: 1 });
      expect(JSON.parse(readableMatchSignals(dbMock.insert.mock.results[0].value.values.mock.calls[0][0].matchSignals)!).legacyInvoiceNumbers).toBeUndefined();
    });

    it('does not treat a late-removals invoice (negative disputeRound) as legacy', async () => {
      const late = { ...legacyInvoice, id: 'i-late', invoiceNumber: 'INV-LATE', disputeRound: -1 };
      arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-10') }], [[], candidateRows, [account], [], []], [], [late]);
      dbMock.insert.mockReturnValue(queryChain([{ id: 'x' }]));
      const { runBackfillDetection } = await import('@/lib/deletion-detection');
      const { readableMatchSignals } = await import('@/lib/db-encryption');
      const result = await runBackfillDetection(input);
      expect(result).toMatchObject({ created: 1, skipped: [] });
      expect(JSON.parse(readableMatchSignals(dbMock.insert.mock.results[0].value.values.mock.calls[0][0].matchSignals)!).legacyInvoiceNumbers).toBeUndefined();
    });

    it('proceeds for a later response and records only invoice numbers on the charge', async () => {
      arrange(
        [{ id: 'd1', responseReceivedAt: new Date('2024-03-10') }],
        [candidateRows, [account], [item], [], []],
        [],
        [legacyInvoice],
      );
      dbMock.insert.mockReturnValue(queryChain([{ id: 'x' }]));
      const { runBackfillDetection } = await import('@/lib/deletion-detection');
      const { readableMatchSignals } = await import('@/lib/db-encryption');
      await expect(runBackfillDetection(input)).resolves.toMatchObject({ created: 1, skipped: [] });
      const rawSignals = dbMock.insert.mock.results[0].value.values.mock.calls[0][0].matchSignals;
      expect(rawSignals).not.toContain('INV-1');
      const signals = JSON.parse(readableMatchSignals(rawSignals)!);
      expect(signals.legacyInvoiceNumbers).toEqual(['INV-1']);
      expect(JSON.stringify(signals)).not.toContain('i1');
    });
  });
});

describe('loadBaselineRow', () => {
  it.each(['missing key', 'damaged tag', 'truncated value', 'display sentinel'])('refuses masked proof and manual baselines with a %s', async kind => {
    const { encrypt } = await import('@/lib/encryption');
    const { loadReportMatchRows, loadBaselineRow } = await import('@/lib/deletion-detection');
    const encrypted = encrypt('MIDLAND')!;
    const creditorName = kind === 'missing key' ? encrypted.replace(/^v3:[^:]+:/, 'v3:unavailable:')
      : kind === 'damaged tag' ? encrypted.replace(/(:[a-f0-9]{32}):/i, `:${'0'.repeat(32)}:`)
      : kind === 'truncated value' ? 'v3:broken' : '[decryption-failed]';
    dbMock.select.mockReturnValueOnce(queryChain([{ ...account, creditorName }]))
      .mockReturnValueOnce(queryChain([{ source: 'manual', creditAccountId: null, creditorName }]));
    await expect(loadReportMatchRows('r2')).rejects.toThrow(/billing identity/i);
    await expect(loadBaselineRow({ baselineReportId: 'r1', negativeItemId: 'n1', bureau: 'experian' })).rejects.toThrow(/billing identity/i);
  });

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('builds a manual item baseline from the item own values', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ creditAccountId: null, source: 'manual', creditorName: 'MIDLAND', originalCreditor: 'CAPITAL ONE', amount: 4200 }]));
    const { loadBaselineRow } = await import('@/lib/deletion-detection');
    await expect(loadBaselineRow({ baselineReportId: 'r1', negativeItemId: 'n1', bureau: 'equifax' })).resolves.toEqual({
      id: 'n1', bureau: 'equifax', creditorName: 'MIDLAND', originalCreditor: 'CAPITAL ONE', accountNumber: null, accountType: null,
      accountStatus: null, dateOpened: null, balance: 4200, isNegative: true,
    });
    expect(dbMock.select).toHaveBeenCalledTimes(1);
  });

  it('still returns null for a parsed item with no linked account', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ creditAccountId: null, source: 'parsed', creditorName: 'MIDLAND', originalCreditor: null, amount: null }]));
    const { loadBaselineRow } = await import('@/lib/deletion-detection');
    await expect(loadBaselineRow({ baselineReportId: 'r1', negativeItemId: 'n1', bureau: 'equifax' })).resolves.toBeNull();
  });
});
