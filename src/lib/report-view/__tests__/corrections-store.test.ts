import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { decrypt, isCiphertextValue } from '@/lib/encryption';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
// Stand-in for the real helpers: a stored 'enc:' marker decrypts to plaintext.
const unwrapValue = (value: string | null | undefined) => (typeof value === 'string' ? value.replace(/^enc:/, '') : value ?? null);
const unwrap = (data: Record<string, unknown>) => ({ ...data, creditorName: typeof data.creditorName === 'string' ? data.creditorName.replace(/^enc:/, '') : data.creditorName });
const wrap = (data: Record<string, unknown>) => ({ ...data, creditorName: `enc:${data.creditorName}` });
const unwrapCorrection = <T extends { originalValue?: string | null; correctedValue?: string | null }>(row: T): T => ({
  ...row,
  ...(row.originalValue !== undefined ? { originalValue: unwrapValue(row.originalValue) } : {}),
  ...(row.correctedValue !== undefined ? { correctedValue: unwrapValue(row.correctedValue) } : {}),
});
vi.mock('@/lib/db-encryption', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db-encryption')>()),
  DECRYPTION_FAILED: '[decryption-failed]',
  decryptCreditAccountData: unwrap,
  decryptNegativeItemData: unwrap,
  encryptNegativeItemData: wrap,
  encryptItemCorrectionValue: (value: string | null | undefined) => (value ? `enc:${value}` : value ?? null),
  decryptItemCorrectionData: unwrapCorrection,
  safeDecryptItemCorrectionData: unwrapCorrection,
}));

const now = new Date('2026-12-05T00:00:00Z');
const base = { clientId: 'c1', creditReportId: 'r1', targetKind: 'credit_account' as const, targetId: 'a1', field: 'creditor_name', value: 'Midland Funding', reason: 'Parser misread', actorUserId: 'u1', now };
const account = { id: 'a1', creditorName: 'MIDLND', balance: 1200 };

/** Every where() condition of a query chain, rendered, with its parameters. */
function renderedWhere(chain: ReturnType<typeof queryChain>) {
  const dialect = new PgDialect();
  const queries = chain.where.mock.calls.map((call) => dialect.sqlToQuery(call[0] as SQL));
  return { sql: queries.map((query) => query.sql).join(' and '), params: queries.flatMap((query) => query.params) };
}

function activityOf(insert: ReturnType<typeof queryChain>) {
  return insert.values.mock.calls.map((call) => call[0]).find((value) => value && 'action' in value);
}

describe('corrections store', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
  });

  describe('saveCorrection', () => {
    const parent = queryChain([{ id: 'r1' }]);
    beforeEach(() => { dbMock.select.mockReturnValueOnce(parent); });
    it.each(['negative_item', 'credit_account'] as const)('locks the client report before a %s correction', async targetKind => {
      const { creditReports } = await import('@/db/schema');
      const { saveCorrection } = await import('@/lib/report-view/corrections-store');
      const target = queryChain([]);
      dbMock.select.mockReturnValueOnce(target);
      await saveCorrection({ ...base, targetKind });
      expect(parent.from).toHaveBeenCalledWith(creditReports);
      expect(parent.for).toHaveBeenCalledWith('update');
      expect(renderedWhere(parent).params).toEqual(['r1', 'c1']);
      expect(parent.for).toHaveBeenCalledBefore(target.for);
    });
    it('saves a first correction with the parsed value as original and audits it', async () => {
      dbMock.select.mockReturnValueOnce(queryChain([account])).mockReturnValueOnce(queryChain([]));
      const insert = queryChain(undefined);
      dbMock.insert.mockReturnValue(insert);
      const { saveCorrection } = await import('@/lib/report-view/corrections-store');
      const result = await saveCorrection(base);
      expect(result).toMatchObject({ result: 'saved' });
      expect(dbMock.update).not.toHaveBeenCalled();
      const rows = insert.values.mock.calls.map((call) => call[0]);
      expect(rows[0]).toMatchObject({ clientId: 'c1', creditReportId: 'r1', targetKind: 'credit_account', targetId: 'a1', field: 'creditor_name', originalValue: 'enc:MIDLND', createdById: 'u1' });
      expect(isCiphertextValue(rows[0].correctedValue)).toBe(true);
      expect(decrypt(String(rows[0].correctedValue))).toBe('Midland Funding');
      expect(isCiphertextValue(rows[0].reason)).toBe(true);
      expect(decrypt(String(rows[0].reason))).toBe('Parser misread');
      expect(activityOf(insert)).toMatchObject({ action: 'item_correction.saved', subjectType: 'credit_account', subjectId: 'a1', actorUserId: 'u1' });
      expect(JSON.parse(activityOf(insert).metadata)).toEqual({ field: 'creditor_name', creditReportId: 'r1' });
    });

    it('supersedes the live correction and keeps its original value', async () => {
      dbMock.select.mockReturnValueOnce(queryChain([account])).mockReturnValueOnce(queryChain([{ id: 'k1', originalValue: 'MIDLND', correctedValue: 'Midland' }]));
      const update = queryChain(undefined);
      const insert = queryChain(undefined);
      dbMock.update.mockReturnValue(update);
      dbMock.insert.mockReturnValue(insert);
      const { saveCorrection } = await import('@/lib/report-view/corrections-store');
      await expect(saveCorrection(base)).resolves.toMatchObject({ result: 'saved' });
      expect(update.set).toHaveBeenCalledWith({ supersededAt: now });
      expect(insert.values.mock.calls[0][0]).toMatchObject({ originalValue: 'enc:MIDLND' });
      expect(isCiphertextValue(insert.values.mock.calls[0][0].correctedValue)).toBe(true);
      expect(decrypt(String(insert.values.mock.calls[0][0].correctedValue))).toBe('Midland Funding');
    });

    it('compares against the decrypted parsed value', async () => {
      dbMock.select.mockReturnValueOnce(queryChain([{ ...account, creditorName: 'enc:MIDLND' }])).mockReturnValueOnce(queryChain([]));
      const { saveCorrection } = await import('@/lib/report-view/corrections-store');
      await expect(saveCorrection({ ...base, value: 'MIDLND' })).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'NO_CHANGE' });
      expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it('records the decrypted parsed value, never the ciphertext, as the original', async () => {
      dbMock.select.mockReturnValueOnce(queryChain([{ ...account, creditorName: 'enc:MIDLND' }])).mockReturnValueOnce(queryChain([]));
      const insert = queryChain(undefined);
      dbMock.insert.mockReturnValue(insert);
      const { saveCorrection } = await import('@/lib/report-view/corrections-store');
      await expect(saveCorrection(base)).resolves.toMatchObject({ result: 'saved' });
      expect(insert.values.mock.calls[0][0]).toMatchObject({ originalValue: 'enc:MIDLND' });
      expect(isCiphertextValue(insert.values.mock.calls[0][0].correctedValue)).toBe(true);
      expect(decrypt(String(insert.values.mock.calls[0][0].correctedValue))).toBe('Midland Funding');
    });

    it('refuses to record the unreadable marker as the original value', async () => {
      dbMock.select.mockReturnValueOnce(queryChain([{ ...account, creditorName: 'enc:[decryption-failed]' }])).mockReturnValueOnce(queryChain([]));
      const { saveCorrection } = await import('@/lib/report-view/corrections-store');
      await expect(saveCorrection(base)).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'VALUE_UNREADABLE' });
      expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it.each([
      [{ field: 'payment_history' }, 400, 'FIELD_NOT_ALLOWED'],
      [{ field: 'balance', value: '12.5' }, 400, 'INVALID_VALUE'],
      [{ reason: '  ' }, 400, 'REASON_REQUIRED'],
    ])('refuses %j with %s %s and writes nothing', async (override, status, code) => {
      dbMock.select.mockReturnValueOnce(queryChain([account])).mockReturnValueOnce(queryChain([]));
      const { saveCorrection } = await import('@/lib/report-view/corrections-store');
      await expect(saveCorrection({ ...base, ...override })).resolves.toMatchObject({ result: 'rejected', status, code });
      expect(dbMock.insert).not.toHaveBeenCalled();
      expect(dbMock.update).not.toHaveBeenCalled();
    });

    it('returns 404 when the target is not on this client report', async () => {
      const target = queryChain([]);
      dbMock.select.mockReturnValueOnce(target);
      const { saveCorrection } = await import('@/lib/report-view/corrections-store');
      await expect(saveCorrection(base)).resolves.toMatchObject({ result: 'rejected', status: 404, code: 'NOT_FOUND' });
      const where = renderedWhere(target);
      expect(where.sql).toContain('"client_id" = $');
      expect(where.params).toContain('c1');
    });

    const failingInsert = (error: unknown) => {
      dbMock.select.mockReturnValueOnce(queryChain([account])).mockReturnValueOnce(queryChain([]));
      const insert = queryChain(undefined);
      (insert as { then: unknown }).then = (_resolve: unknown, reject: (reason: unknown) => void) => reject(error);
      dbMock.insert.mockReturnValue(insert);
    };

    it('turns a concurrent double save into a typed 409 without throwing', async () => {
      failingInsert({ code: '23505', constraint: 'item_corrections_one_live' });
      const { saveCorrection } = await import('@/lib/report-view/corrections-store');
      await expect(saveCorrection(base)).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'NO_CHANGE' });
    });

    it('rethrows a generic error for any other unique violation', async () => {
      failingInsert({ code: '23505', constraint: 'item_corrections_pkey' });
      const { saveCorrection } = await import('@/lib/report-view/corrections-store');
      await expect(saveCorrection(base)).rejects.toThrow('Saving an item correction failed');
    });
  });

  describe('addManualItem', () => {
    const manual = { clientId: 'c1', creditReportId: 'r1', creditorName: 'Portfolio Recovery', itemType: 'collection' as const, onTransunion: false, onExperian: true, onEquifax: false, reason: 'Visible on page 7', actorUserId: 'u1', now };

    it('inserts a manual item with its source, reason and an audit row', async () => {
      dbMock.select.mockReturnValueOnce(queryChain([{ id: 'r1', bureau: 'experian' }]));
      const insert = queryChain(undefined);
      dbMock.insert.mockReturnValue(insert);
      const { addManualItem } = await import('@/lib/report-view/corrections-store');
      const result = await addManualItem(manual);
      expect(result).toMatchObject({ result: 'created' });
      const inserted = insert.values.mock.calls[0][0] as Record<string, unknown>;
      expect(inserted).toMatchObject({ clientId: 'c1', creditReportId: 'r1', source: 'manual', createdById: 'u1', riskSeverity: 'medium', onExperian: true });
      expect(isCiphertextValue(inserted.creditorName)).toBe(true);
      expect(decrypt(String(inserted.creditorName))).toBe('Portfolio Recovery');
      expect(isCiphertextValue(inserted.manualReason)).toBe(true);
      expect(decrypt(String(inserted.manualReason))).toBe('Visible on page 7');
      expect(activityOf(insert)).toMatchObject({ action: 'negative_item.manual_added', subjectType: 'negative_item' });
    });

    it('returns 404 for a report that is not the client\'s', async () => {
      const report = queryChain([]);
      dbMock.select.mockReturnValueOnce(report);
      const { addManualItem } = await import('@/lib/report-view/corrections-store');
      await expect(addManualItem(manual)).resolves.toMatchObject({ result: 'rejected', status: 404 });
      const where = renderedWhere(report);
      expect(where.sql).toContain('"credit_reports"."client_id" = $');
      expect(where.params).toContain('c1');
      expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it('refuses an account from another report', async () => {
      dbMock.select.mockReturnValueOnce(queryChain([{ id: 'r1', bureau: 'experian' }])).mockReturnValueOnce(queryChain([]));
      const { addManualItem } = await import('@/lib/report-view/corrections-store');
      await expect(addManualItem({ ...manual, creditAccountId: 'other' })).resolves.toMatchObject({ result: 'rejected', status: 400, code: 'INVALID_VALUE' });
      expect(dbMock.insert).not.toHaveBeenCalled();
    });
  });

  describe('setDisposition', () => {
    const input = { clientId: 'c1', negativeItemId: 'n1', disposition: 'not_disputing' as const, reason: 'Client is paying it', actorUserId: 'u1', now };

    const restoration = { id: 'e1', serviceType: 'credit_restoration', openedAt: new Date('2026-01-01T00:00:00Z') };
    const roundEntry = (negativeItemId: string) => ({ negativeItemId, bureaus: ['experian'], reasonCode: 'not_mine', reasonText: 'Not mine', evidenceDocumentIds: [], addedById: 'u0', addedAt: now.toISOString() });

    it('updates the disposition columns and audits', async () => {
      const itemChain = queryChain([{ id: 'n1', disposition: 'disputable', reportEngagementId: null }]);
      dbMock.select
        .mockReturnValueOnce(itemChain)
        .mockReturnValueOnce(queryChain([restoration]))
        .mockReturnValueOnce(queryChain([{ id: 'cycle-1', cycleNumber: 1, itemSelection: JSON.stringify([roundEntry('n2')]) }]));
      const update = queryChain(undefined);
      const insert = queryChain(undefined);
      dbMock.update.mockReturnValue(update);
      dbMock.insert.mockReturnValue(insert);
      const { setDisposition } = await import('@/lib/report-view/corrections-store');
      await expect(setDisposition(input)).resolves.toEqual({ result: 'updated' });
      expect(itemChain.for).toHaveBeenCalledWith('update', expect.anything());
      expect(update.set).toHaveBeenCalledWith({ disposition: 'not_disputing', dispositionReason: expect.any(String), dispositionById: 'u1', dispositionAt: now });
      const storedReason = (update.set.mock.calls[0][0] as { dispositionReason: string }).dispositionReason;
      expect(isCiphertextValue(storedReason)).toBe(true);
      expect(storedReason).not.toContain('Client is paying it');
      expect(decrypt(storedReason)).toBe('Client is paying it');
      expect(activityOf(insert)).toMatchObject({ action: 'negative_item.disposition_changed', subjectType: 'negative_item', subjectId: 'n1' });
    });

    it('refuses not disputing an item that is in the engagement\'s draft round list with 409 IN_NEXT_ROUND', async () => {
      dbMock.select
        .mockReturnValueOnce(queryChain([{ id: 'n1', disposition: 'disputable', reportEngagementId: null }]))
        .mockReturnValueOnce(queryChain([restoration]))
        .mockReturnValueOnce(queryChain([{ id: 'cycle-1', cycleNumber: 1, itemSelection: JSON.stringify([roundEntry('n1')]) }]));
      const { setDisposition } = await import('@/lib/report-view/corrections-store');
      await expect(setDisposition(input)).resolves.toEqual({ result: 'rejected', status: 409, code: 'IN_NEXT_ROUND', error: 'Remove it from the round list first' });
      expect(dbMock.update).not.toHaveBeenCalled();
      expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it('allows not disputing when the client has no round engagement', async () => {
      dbMock.select
        .mockReturnValueOnce(queryChain([{ id: 'n1', disposition: 'disputable', reportEngagementId: null }]))
        .mockReturnValueOnce(queryChain([]));
      dbMock.update.mockReturnValue(queryChain(undefined));
      dbMock.insert.mockReturnValue(queryChain(undefined));
      const { setDisposition } = await import('@/lib/report-view/corrections-store');
      await expect(setDisposition(input)).resolves.toEqual({ result: 'updated' });
    });

    it('clears the reason when the item becomes disputable again', async () => {
      dbMock.select.mockReturnValueOnce(queryChain([{ id: 'n1', disposition: 'not_disputing', reportEngagementId: null }]));
      const update = queryChain(undefined);
      dbMock.update.mockReturnValue(update);
      dbMock.insert.mockReturnValue(queryChain(undefined));
      const { setDisposition } = await import('@/lib/report-view/corrections-store');
      await setDisposition({ ...input, disposition: 'disputable', reason: 'ignored' });
      expect(update.set).toHaveBeenCalledWith(expect.objectContaining({ disposition: 'disputable', dispositionReason: null }));
    });

    it('returns 404 for an unknown item and 400 for a missing reason', async () => {
      const item = queryChain([]);
      dbMock.select.mockReturnValueOnce(item);
      const { setDisposition } = await import('@/lib/report-view/corrections-store');
      await expect(setDisposition(input)).resolves.toMatchObject({ result: 'rejected', status: 404 });
      const where = renderedWhere(item);
      expect(where.sql).toContain('"negative_items"."client_id" = $');
      expect(where.params).toContain('c1');
      await expect(setDisposition({ ...input, reason: null })).resolves.toMatchObject({ result: 'rejected', status: 400, code: 'REASON_REQUIRED' });
    });
  });

  it('loadCorrections returns the report corrections, read by report and client', async () => {
    const chain = queryChain([{ id: 'k1' }]);
    dbMock.select.mockReturnValueOnce(chain);
    const { loadCorrections } = await import('@/lib/report-view/corrections-store');
    await expect(loadCorrections('c1', 'r1')).resolves.toEqual([{ id: 'k1' }]);
    const where = renderedWhere(chain);
    expect(where.sql).toContain('"item_corrections"."client_id" = $');
    expect(where.params).toEqual(expect.arrayContaining(['c1', 'r1']));
  });
});
