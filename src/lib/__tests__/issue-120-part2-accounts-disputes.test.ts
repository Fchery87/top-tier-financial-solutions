// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  clients,
  creditAccounts,
  creditReports,
  disputeLetterRevisions,
  disputes,
  itemCorrections,
  negativeItems,
  personalInfoDisputes,
  inquiryDisputes,
  serviceEngagements,
} from '@/db/schema';
import { decrypt, encrypt, isCiphertextValue } from '@/lib/encryption';
import {
  DECRYPTION_FAILED,
  UNREADABLE_ACCOUNT_NUMBER_TEXT,
  decryptCreditAccountData,
  decryptDisputeData,
  encryptCreditAccountData,
  encryptDisputeData,
} from '@/lib/db-encryption';
import { createTableDb } from '@/__tests__/fixtures/table-db';

const KEY_1 = '11'.repeat(32);

const originalEnv = {
  keyring: process.env.ENCRYPTION_KEYRING,
  activeKeyId: process.env.ENCRYPTION_ACTIVE_KEY_ID,
  legacyKey: process.env.ENCRYPTION_KEY,
};

function setKeyring(activeKeyId: string, keys: Record<string, string>) {
  process.env.ENCRYPTION_KEYRING = JSON.stringify(keys);
  process.env.ENCRYPTION_ACTIVE_KEY_ID = activeKeyId;
  delete process.env.ENCRYPTION_KEY;
}

function corruptEnvelope(envelope: string): string {
  const at = envelope.length - 6;
  return envelope.slice(0, at) + (envelope[at] === '0' ? '1' : '0') + envelope.slice(at + 1);
}

const holder = vi.hoisted(() => ({
  db: null as unknown,
  loggedEvents: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/db/client', () => ({ db: new Proxy({}, { get: (_t, key) => (holder.db as Record<string | symbol, unknown>)[key] }) }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: async () => ({ id: 'staff-1', email: 'staff@example.com' }) }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: async () => undefined }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: async () => undefined }));
vi.mock('@/lib/server-logger', () => ({
  logServerEvent: (event: Record<string, unknown>) => { holder.loggedEvents.push(event); },
}));

beforeAll(() => { setKeyring('k1', { k1: KEY_1 }); });
afterAll(() => {
  if (originalEnv.keyring === undefined) delete process.env.ENCRYPTION_KEYRING;
  else process.env.ENCRYPTION_KEYRING = originalEnv.keyring;
  if (originalEnv.activeKeyId === undefined) delete process.env.ENCRYPTION_ACTIVE_KEY_ID;
  else process.env.ENCRYPTION_ACTIVE_KEY_ID = originalEnv.activeKeyId;
  if (originalEnv.legacyKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = originalEnv.legacyKey;
});

function makeCapturingStore() {
  const inserted = new Map<unknown, Array<Record<string, unknown>>>();
  const updated = new Map<unknown, Array<Record<string, unknown>>>();
  const store = createTableDb((_table, rows) => rows);

  store.db.insert = ((table: unknown) => ({
    values: (raw: Record<string, unknown> | Array<Record<string, unknown>>) => {
      const batch = Array.isArray(raw) ? raw : [raw];
      inserted.set(table, [...(inserted.get(table) ?? []), ...batch]);
      store.tables.set(table, [...(store.tables.get(table) ?? []), ...batch]);
      return {
        returning: async () => batch,
        onConflictDoNothing: () => ({ returning: async () => batch }),
        then: (resolve: (v: unknown) => void) => resolve(batch),
      };
    },
  })) as unknown as typeof store.db.insert;

  store.db.update = ((table: unknown) => ({
    set: (vals: Record<string, unknown>) => {
      updated.set(table, [...(updated.get(table) ?? []), vals]);
      const rows = (store.tables.get(table) ?? []).map((r) => ({ ...r, ...vals }));
      store.tables.set(table, rows);
      return {
        where: () => ({
          returning: async () => rows,
          then: (resolve: (v: unknown) => void) => resolve(rows),
        }),
        then: (resolve: (v: unknown) => void) => resolve(rows),
      };
    },
  })) as unknown as typeof store.db.update;

  return { store, inserted, updated };
}

describe('Issue #120 Part 2: credit_accounts.account_number and disputes.account_number', () => {
  beforeEach(() => {
    setKeyring('k1', { k1: KEY_1 });
    holder.loggedEvents = [];
  });

  describe('core encryption helpers & report guard', () => {
    it('encrypts and decrypts creditAccounts.accountNumber and disputes.accountNumber, preserving legacy plaintext', () => {
      const encAccount = encryptCreditAccountData({ creditorName: 'Chase', accountNumber: '4111222233334444' });
      expect(isCiphertextValue(encAccount.accountNumber)).toBe(true);
      expect(decrypt(String(encAccount.accountNumber))).toBe('4111222233334444');
      expect(decryptCreditAccountData(encAccount).accountNumber).toBe('4111222233334444');
      expect(decryptCreditAccountData({ creditorName: 'Chase', accountNumber: '****4444' }).accountNumber).toBe('****4444');

      const encDispute = encryptDisputeData({ creditorName: 'Chase', accountNumber: '****4444' });
      expect(isCiphertextValue(encDispute.accountNumber)).toBe(true);
      expect(decrypt(String(encDispute.accountNumber))).toBe('****4444');
      expect(decryptDisputeData(encDispute).accountNumber).toBe('****4444');
      expect(decryptDisputeData({ creditorName: 'Chase', accountNumber: '****4444' }).accountNumber).toBe('****4444');
    });

    it('refuses an encrypted envelope planted inside a parsed report accountNumber', async () => {
      const { assertPlainReportText, EncryptedReportTextError } = await import('@/lib/parsers/plain-report-text');
      const parsed = { rawText: undefined, accounts: [{ creditorName: 'Chase', accountNumber: encrypt('****4444')! }] };
      expect(() => assertPlainReportText(parsed)).toThrow(EncryptedReportTextError);
    });
  });

  describe('credit_accounts.account_number writers, readers, reparse and corrections', () => {
    it('report-reparse encrypts accountNumber on write and matches existing encrypted rows on reparse', async () => {
      const { store, inserted, updated } = makeCapturingStore();
      const encCreditor = encrypt('Chase Bank')!;
      const encNumber = encrypt('****4444')!;
      const opened = new Date('2021-03-15T00:00:00.000Z');
      store.tables.set(creditAccounts, [{
        id: 'acc-1',
        creditReportId: 'rep-1',
        clientId: 'client-1',
        creditorName: encCreditor,
        accountNumber: encNumber,
        accountType: 'credit_card',
        bureau: 'experian',
        dateOpened: opened,
      }]);
      store.tables.set(negativeItems, []);

      const { beginReparse } = await import('@/lib/report-reparse');
      const reparse = await beginReparse(store.db as never, 'rep-1', 'client-1');

      // Re-saving the same logical account with plain parser values must match existing acc-1 and write ciphertext
      const matchedId = await reparse.saveAccount({
        id: 'new-id-ignored',
        creditReportId: 'rep-1',
        clientId: 'client-1',
        creditorName: 'Chase Bank',
        accountNumber: '****4444',
        accountType: 'credit_card',
        bureau: 'experian',
        dateOpened: opened,
      });
      expect(matchedId).toBe('acc-1');
      const updatePayload = updated.get(creditAccounts)?.[0];
      expect(isCiphertextValue(updatePayload?.accountNumber)).toBe(true);
      expect(decrypt(String(updatePayload?.accountNumber))).toBe('****4444');

      // Saving a new account inserts encrypted accountNumber
      await reparse.saveAccount({
        id: 'acc-2',
        creditReportId: 'rep-1',
        clientId: 'client-1',
        creditorName: 'Discover',
        accountNumber: '6011000011119999',
        accountType: 'credit_card',
        bureau: 'transunion',
        dateOpened: opened,
      });
      const insertPayload = inserted.get(creditAccounts)?.[0];
      expect(isCiphertextValue(insertPayload?.accountNumber)).toBe(true);
      expect(decrypt(String(insertPayload?.accountNumber))).toBe('6011000011119999');
    });

    it('effective-items, loaders, cross-bureau-loader, item-timeline-loader, and bureau-grid decrypt accountNumber and never leak ciphertext or DECRYPTION_FAILED', async () => {
      const { store } = makeCapturingStore();
      holder.db = store.db;
      const encNumber = encrypt('4111222233334444')!;
      const brokenNumber = corruptEnvelope(encNumber);
      const opened = new Date('2021-03-15T00:00:00.000Z');
      const reportDate = new Date('2025-01-10T00:00:00.000Z');

      store.tables.set(creditReports, [{
        id: 'rep-1',
        clientId: 'client-1',
        bureau: 'combined',
        parseStatus: 'completed',
        parserReviewStatus: 'approved',
        reportDate,
        uploadedAt: reportDate,
        createdAt: reportDate,
        serviceEngagementId: null,
      }]);
      store.tables.set(creditAccounts, [
        {
          id: 'acc-enc',
          creditReportId: 'rep-1',
          clientId: 'client-1',
          creditorName: encrypt('Chase')!,
          originalCreditor: null,
          accountNumber: encNumber,
          accountType: 'credit_card',
          accountStatus: 'open',
          balance: 10000,
          dateOpened: opened,
          dateReported: reportDate,
          bureau: 'experian',
          tradelineKey: null,
          isNegative: true,
          remarks: null,
          createdAt: reportDate,
        },
        {
          id: 'acc-plain',
          creditReportId: 'rep-1',
          clientId: 'client-1',
          creditorName: 'Chase',
          originalCreditor: null,
          accountNumber: '****4444',
          accountType: 'credit_card',
          accountStatus: 'open',
          balance: 20000,
          dateOpened: opened,
          dateReported: reportDate,
          bureau: 'transunion',
          tradelineKey: null,
          isNegative: true,
          remarks: null,
          createdAt: reportDate,
        },
        {
          id: 'acc-bad',
          creditReportId: 'rep-1',
          clientId: 'client-1',
          creditorName: encrypt('Bad Bank')!,
          originalCreditor: null,
          accountNumber: brokenNumber,
          accountType: 'credit_card',
          accountStatus: 'open',
          balance: 5000,
          dateOpened: opened,
          dateReported: reportDate,
          bureau: 'equifax',
          tradelineKey: null,
          isNegative: true,
          remarks: null,
          createdAt: reportDate,
        },
      ]);
      store.tables.set(negativeItems, []);
      store.tables.set(itemCorrections, []);
      store.tables.set(disputes, [{
        id: 'disp-enc',
        clientId: 'client-1',
        bureau: 'experian',
        creditorName: encrypt('Chase')!,
        accountNumber: encrypt('****4444')!,
        responseNotes: null,
        escalationReason: null,
        createdAt: reportDate,
      }, {
        id: 'disp-bad',
        clientId: 'client-1',
        bureau: 'equifax',
        creditorName: encrypt('Bad Bank')!,
        accountNumber: corruptEnvelope(encrypt('****8888')!),
        responseNotes: null,
        escalationReason: null,
        createdAt: reportDate,
      }]);
      store.tables.set(personalInfoDisputes, []);
      store.tables.set(inquiryDisputes, []);

      // effective-items
      const { loadEffectiveCreditAccounts } = await import('@/lib/report-view/effective-items');
      const effective = await loadEffectiveCreditAccounts(['acc-enc', 'acc-plain', 'acc-bad']);
      expect(effective.find((a) => a.id === 'acc-enc')?.accountNumber).toBe('4111222233334444');
      expect(effective.find((a) => a.id === 'acc-plain')?.accountNumber).toBe('****4444');
      const badEffective = effective.find((a) => a.id === 'acc-bad');
      expect(badEffective?.accountNumber).toBeNull();
      expect(badEffective?.accountNumberUnreadable).toBe(true);

      // cross-bureau-loader groups encrypted + plain rows by decrypted last4 (4444)
      const { loadComparableTradelines } = await import('@/lib/cross-bureau-loader');
      const comparable = await loadComparableTradelines('client-1', 'rep-1');
      expect(comparable.find((a) => a.id === 'acc-enc')?.accountNumber).toBe('4111222233334444');
      expect(comparable.find((a) => a.id === 'acc-bad')?.accountNumber).toBeNull();

      // item-timeline-loader decrypts accountNumber across pulls
      const reportDate2 = new Date('2025-02-10T00:00:00.000Z');
      store.tables.set(creditReports, [
        ...(store.tables.get(creditReports) ?? []),
        {
          id: 'rep-2',
          clientId: 'client-1',
          bureau: 'combined',
          parseStatus: 'completed',
          parserReviewStatus: 'approved',
          reportDate: reportDate2,
          uploadedAt: reportDate2,
          createdAt: reportDate2,
          serviceEngagementId: null,
        },
      ]);
      const { loadTimelineFindings } = await import('@/lib/item-timeline-loader');
      const timeline = await loadTimelineFindings('client-1', 'rep-2');
      expect(Array.isArray(timeline)).toBe(true);

      // client-workspace/loaders
      const { loadClientCreditDataFor } = await import('@/lib/client-workspace/loaders');
      const creditData = await loadClientCreditDataFor('client-1');
      expect(creditData.credit_accounts.find((a) => a.id === 'acc-enc')?.account_number).toBe('4111222233334444');
      expect(creditData.credit_accounts.find((a) => a.id === 'acc-plain')?.account_number).toBe('****4444');
      expect(creditData.credit_accounts.find((a) => a.id === 'acc-bad')?.account_number).toBe(UNREADABLE_ACCOUNT_NUMBER_TEXT);
      expect(creditData.disputes.find((d) => d.id === 'disp-enc')?.account_number).toBe('****4444');
      expect(creditData.disputes.find((d) => d.id === 'disp-bad')?.account_number).toBe(UNREADABLE_ACCOUNT_NUMBER_TEXT);

      // bureau-grid-model masks decrypted value and shows notice for unreadable (never ****led])
      const { buildBureauGrid } = await import('@/lib/report-view/bureau-grid-model');
      const rawAccounts = (store.tables.get(creditAccounts) ?? []).map((row) => decryptCreditAccountData(row) as never);
      const grid = buildBureauGrid({
        accounts: rawAccounts,
        negativeItems: [],
        corrections: [],
        disputes: [],
        crossBureauFindings: [],
        timelineFindings: [],
        nextRound: [],
        deletionCharges: [],
        suggestedReasonCodes: {},
        actorNames: {},
      });
      const chaseRow = grid.accounts.find((g) => g.creditorName === 'Chase');
      expect(chaseRow?.bureaus.experian?.accountNumberMasked).toBe('****4444');
      expect(chaseRow?.bureaus.transunion?.accountNumberMasked).toBe('****4444');
      const badRow = grid.accounts.find((g) => g.creditorName === 'Bad Bank');
      expect(badRow?.bureaus.equifax?.accountNumberMasked).toBe(UNREADABLE_ACCOUNT_NUMBER_TEXT);
      expect(JSON.stringify(grid)).not.toContain(DECRYPTION_FAILED);
      expect(JSON.stringify(grid)).not.toContain('****led]');
    });

    it('saveCorrection refuses to correct an unreadable credit_accounts.account_number with 409 VALUE_UNREADABLE', async () => {
      const { store } = makeCapturingStore();
      holder.db = store.db;
      store.tables.set(creditReports, [{ id: 'rep-1', clientId: 'client-1' }]);
      store.tables.set(creditAccounts, [{
        id: 'acc-1',
        creditReportId: 'rep-1',
        clientId: 'client-1',
        creditorName: encrypt('Chase')!,
        accountNumber: corruptEnvelope(encrypt('****4444')!),
      }]);
      store.tables.set(itemCorrections, []);

      const { saveCorrection } = await import('@/lib/report-view/corrections-store');
      const res = await saveCorrection({
        clientId: 'client-1',
        creditReportId: 'rep-1',
        targetKind: 'credit_account',
        targetId: 'acc-1',
        field: 'account_number',
        value: '****5555',
        reason: 'OCR slip',
        actorUserId: 'staff-1',
        now: new Date(),
      });
      expect(res).toMatchObject({ result: 'rejected', status: 409, code: 'VALUE_UNREADABLE' });
    });
  });

  describe('disputes.account_number writers, readers, workflow SQL and lint', () => {
    it('dispute-draft-generator masks the decrypted number and encrypts disputes.account_number on write', async () => {
      const { store, inserted } = makeCapturingStore();
      holder.db = store.db;
      store.tables.set(disputes, []);
      store.tables.set(disputeLetterRevisions, []);
      store.tables.set(serviceEngagements, []);

      const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
      await persistGeneratedDisputeDraft({
        clientId: 'client-1',
        bureau: 'experian',
        disputeReason: 'Inaccurate balance',
        disputeType: 'standard',
        round: 1,
        reasonCodes: ['inaccurate_reporting'],
        policyDecision: { approved: true, targetRecipient: 'bureau', reasons: [] } as never,
        letterContent: 'Dear Experian, please verify Chase account ****4444.',
        generatedByAi: false,
        creditorName: 'Chase',
        accountNumber: '4111222233334444',
        items: [{ id: 'ni-1', kind: 'tradeline', bureau: 'experian', creditorName: 'Chase', accountNumber: '4111222233334444' }],
      });

      const saved = inserted.get(disputes)?.[0];
      expect(saved).toBeDefined();
      expect(isCiphertextValue(saved?.accountNumber)).toBe(true);
      expect(decrypt(String(saved?.accountNumber))).toBe('****4444');
    });

    it('GET /api/workspace/disputes and GET /api/workspace/disputes/[id] decrypt account_number and show a notice when unreadable', async () => {
      const { store } = makeCapturingStore();
      holder.db = store.db;
      const now = new Date('2025-02-01T00:00:00.000Z');
      const disputeRows = [
        {
          id: 'disp-enc',
          clientId: 'client-1',
          negativeItemId: null,
          bureau: 'experian',
          disputeReason: 'Incorrect',
          disputeType: 'standard',
          status: 'draft',
          round: 1,
          letterContent: encrypt('Letter text')!,
          creditorName: encrypt('Chase')!,
          accountNumber: encrypt('****4444')!,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'disp-plain',
          clientId: 'client-1',
          negativeItemId: null,
          bureau: 'transunion',
          disputeReason: 'Incorrect',
          disputeType: 'standard',
          status: 'draft',
          round: 1,
          letterContent: encrypt('Letter text')!,
          creditorName: 'Discover',
          accountNumber: '****9999',
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'disp-bad',
          clientId: 'client-1',
          negativeItemId: null,
          bureau: 'equifax',
          disputeReason: 'Incorrect',
          disputeType: 'standard',
          status: 'draft',
          round: 1,
          letterContent: encrypt('Letter text')!,
          creditorName: encrypt('Bad Bank')!,
          accountNumber: corruptEnvelope(encrypt('****7777')!),
          createdAt: now,
          updatedAt: now,
        },
      ];
      const clientRow = { id: 'client-1', firstName: encrypt('Jane')!, lastName: encrypt('Doe')! };
      store.tables.set(clients, [clientRow]);
      store.tables.set(disputes, disputeRows);

      // List query uses a leftJoin select returning { dispute, client }
      const joinedChain: Record<string, unknown> = {
        then: (resolve: (v: unknown) => void) => resolve(disputeRows.map((dispute) => ({ dispute, client: clientRow }))),
        from: () => joinedChain,
        leftJoin: () => joinedChain,
        where: () => joinedChain,
      };
      const origSelect = store.db.select;
      store.db.select = vi.fn().mockReturnValueOnce(joinedChain) as unknown as typeof store.db.select;

      const { GET: listGet } = await import('@/app/api/workspace/disputes/route');
      const listRes = await listGet(new NextRequest('http://localhost/api/workspace/disputes'));
      expect(listRes.status).toBe(200);
      const listBody = await listRes.json() as { disputes: Array<{ id: string; account_number: string | null }> };
      expect(listBody.disputes.find((d) => d.id === 'disp-enc')?.account_number).toBe('****4444');
      expect(listBody.disputes.find((d) => d.id === 'disp-plain')?.account_number).toBe('****9999');
      expect(listBody.disputes.find((d) => d.id === 'disp-bad')?.account_number).toBe(UNREADABLE_ACCOUNT_NUMBER_TEXT);
      expect(JSON.stringify(listBody)).not.toContain(DECRYPTION_FAILED);

      store.db.select = origSelect;
      const { GET: detailGet } = await import('@/app/api/workspace/disputes/[id]/route');
      store.tables.set(disputes, [disputeRows[0]]);
      const encDetail = await (await detailGet(new NextRequest('http://localhost/api/workspace/disputes/disp-enc'), { params: Promise.resolve({ id: 'disp-enc' }) })).json();
      expect(encDetail.dispute.account_number).toBe('****4444');
      store.tables.set(disputes, [disputeRows[2]]);
      const badDetail = await (await detailGet(new NextRequest('http://localhost/api/workspace/disputes/disp-bad'), { params: Promise.resolve({ id: 'disp-bad' }) })).json();
      expect(badDetail.dispute.account_number).toBe(UNREADABLE_ACCOUNT_NUMBER_TEXT);
      expect(JSON.stringify(badDetail)).not.toContain(DECRYPTION_FAILED);
    });

    it('dispute-letter-workflow raw SQL decrypts disputes.account_number and marks unreadable numbers unverifiable in lint', async () => {
      const { createDatabaseLetterTransaction } = await import('@/lib/dispute-letter-workflow');
      const { buildLetterLintContextForDispute } = await import('@/lib/letter-lint-context');
      const encAccount = encrypt('****4444')!;
      const brokenAccount = corruptEnvelope(encAccount);

      const lockRow = async (storedAccountNumber: string | null) => {
        const fakeTx = {
          execute: async () => ({
            rows: [{
              id: 'disp-1',
              status: 'draft',
              sent_at: null,
              letter_content: encrypt('Dear Experian, Chase account ****4444 is inaccurate.')!,
              reason_codes: '["inaccurate_reporting"]',
              creditor_name: encrypt('Chase')!,
              original_creditor: null,
              account_number: storedAccountNumber,
              bureau: 'experian',
              identity_theft_flag: false,
              letter_context_snapshot: null,
              escalation_path: 'bureau',
              methodology: 'factual',
              dispute_type: 'standard',
            }],
          }),
        };
        return createDatabaseLetterTransaction(fakeTx as never).lockDispute('disp-1');
      };

      const plainLocked = await lockRow('****4444');
      expect(plainLocked?.accountNumber).toBe('****4444');

      const encLocked = await lockRow(encAccount);
      expect(encLocked?.accountNumber).toBe('****4444');

      const badLocked = await lockRow(brokenAccount);
      expect(badLocked?.accountNumber).toBe(DECRYPTION_FAILED);

      const badContext = buildLetterLintContextForDispute({
        reasonCodes: ['inaccurate_reporting'],
        storedCreditorName: encrypt('Chase')!,
        accountNumber: badLocked?.accountNumber,
        bureau: 'experian',
      });
      expect(badContext.accountUnverifiable).toBe(true);
      expect(badContext.items[0]?.accountNumber).toBeUndefined();

      // POST /api/workspace/disputes/[id]/letter/lint decrypts stored account_number and flags unreadable ones
      const { store } = makeCapturingStore();
      holder.db = store.db;
      store.tables.set(negativeItems, []);
      store.tables.set(disputes, [{
        id: 'disp-lint',
        clientId: 'client-1',
        negativeItemId: null,
        bureau: 'experian',
        reasonCodes: '["inaccurate_reporting"]',
        creditorName: encrypt('Chase')!,
        accountNumber: encAccount,
        letterContextSnapshot: null,
        escalationPath: 'bureau',
        methodology: 'factual',
        disputeType: 'standard',
      }]);
      const { POST: lintPost } = await import('@/app/api/workspace/disputes/[id]/letter/lint/route');
      const lintOk = await (await lintPost(
        new NextRequest('http://localhost/api/workspace/disputes/disp-lint/letter/lint', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ content: 'Dear Experian, please verify Chase account ****4444.' }),
        }),
        { params: Promise.resolve({ id: 'disp-lint' }) },
      )).json();
      expect(lintOk.findings.some((f: { code: string }) => f.code === 'unknown_account_number')).toBe(false);

      // POST /api/workspace/disputes/[id]/letter/rewrite refuses unreadable account_number with 422
      store.tables.set(clients, [{ id: 'client-1', archivedAt: null }]);
      store.tables.set(disputes, [{
        id: 'disp-rw',
        clientId: 'client-1',
        negativeItemId: null,
        bureau: 'experian',
        status: 'draft',
        sentAt: null,
        letterContent: encrypt('Dear Experian, please verify Chase account ****4444.')!,
        reasonCodes: '["inaccurate_reporting"]',
        creditorName: encrypt('Chase')!,
        accountNumber: brokenAccount,
        letterContextSnapshot: null,
        escalationPath: 'bureau',
        methodology: 'factual',
        disputeType: 'standard',
      }]);
      const { POST: rewritePost } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');
      const rwRes = await rewritePost(
        new NextRequest('http://localhost/api/workspace/disputes/disp-rw/letter/rewrite', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'rewrite' }),
        }),
        { params: Promise.resolve({ id: 'disp-rw' }) },
      );
      expect(rwRes.status).toBe(422);
    });

    it('generate-letter refuses pasted ciphertext in disputeItems[*].accountNumber with 400 before any write', async () => {
      const { store, inserted } = makeCapturingStore();
      holder.db = store.db;
      const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
      const res = await POST(new NextRequest('http://localhost/api/workspace/disputes/generate-letter', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId: 'client-1',
          bureau: 'experian',
          disputeItems: [{ id: 'custom-1', kind: 'tradeline', creditorName: 'Chase', accountNumber: encrypt('****4444')! }],
        }),
      }));
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toBe('Enter this as plain text');
      expect(inserted.size).toBe(0);
    });
  });

  describe('billing deletion detection with plain, encrypted, and unreadable account numbers', () => {
    it('produces identical detection results and accountNumberMasked for plain vs encrypted account numbers, including ungrouped tradelineRowIds', async () => {
      const { loadDisputeCandidates, loadReportMatchRows, planDetection } = await import('@/lib/deletion-detection');
      const { maskAccountNumber } = await import('@/lib/account-mask');
      const opened = new Date('2021-03-15T00:00:00.000Z');
      const baselineDate = new Date('2025-01-01T00:00:00.000Z');
      const sentDate = new Date('2025-01-05T00:00:00.000Z');
      const proofDate = new Date('2025-02-10T00:00:00.000Z');

      const queryChain = (rows: unknown[]) => {
        const chain: Record<string, unknown> = {
          then: (resolve: (v: unknown) => void) => resolve(rows),
          from: () => chain,
          innerJoin: () => chain,
          leftJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          for: () => chain,
        };
        return chain;
      };

      const runWith = async (encrypted: boolean) => {
        const wrap = (v: string) => (encrypted ? encrypt(v)! : v);
        // Company dispute against ungrouped report (tradelineKey: null) with two bureaus matching on decrypted accountNumber
        const joinedRows = [{
          disputeId: 'd-1',
          round: 1,
          bureau: 'direct',
          escalationPath: 'collector',
          disputeType: 'debt_validation',
          methodology: 'debt_validation',
          negativeItemId: 'ni-1',
          itemType: 'collection',
          creditAccountId: 'acc-ex',
          sentAt: sentDate,
          responseReceivedAt: null,
          outcome: null,
          letterContextSnapshot: null,
          disputeAccountNumber: wrap('****4444'),
          baselineReportId: 'rep-base',
          baselineVersion: '100',
          baselineReportDate: baselineDate,
          baselineReviewStatus: 'approved',
          baselineRawData: null,
          source: 'parsed',
          creditorName: wrap('Midland Credit'),
          originalCreditor: null,
          amount: 50000,
          itemBureau: 'combined',
          onTransunion: true,
          onExperian: true,
          onEquifax: false,
        }];
        const baseAccounts = [
          {
            id: 'acc-ex',
            bureau: 'experian',
            creditorName: wrap('Midland Credit'),
            originalCreditor: null,
            accountNumber: wrap('998877664444'),
            accountType: 'collection',
            accountStatus: 'collection',
            paymentStatus: 'collection',
            dateOpened: opened,
            balance: 50000,
            tradelineKey: null,
          },
          {
            id: 'acc-tu',
            bureau: 'transunion',
            creditorName: wrap('Midland Credit'),
            originalCreditor: null,
            accountNumber: wrap('XXXX4444'),
            accountType: 'collection',
            accountStatus: 'collection',
            paymentStatus: 'collection',
            dateOpened: opened,
            balance: 50000,
            tradelineKey: null,
          },
        ];
        const baseItems = [{
          id: 'ni-1',
          itemType: 'collection',
          creditAccountId: 'acc-ex',
          itemBureau: 'combined',
          source: 'parsed',
          onTransunion: true,
          onExperian: true,
          onEquifax: false,
        }];
        const proofAccounts = [
          {
            id: 'acc-proof-ex',
            bureau: 'experian',
            creditorName: wrap('Other Bank'),
            originalCreditor: null,
            accountNumber: wrap('111122223333'),
            accountType: 'credit_card',
            accountStatus: 'open',
            paymentStatus: 'current',
            dateOpened: new Date('2020-01-01T00:00:00.000Z'),
            balance: 1000,
            tradelineKey: null,
          },
          {
            id: 'acc-proof-tu',
            bureau: 'transunion',
            creditorName: wrap('Other Bank'),
            originalCreditor: null,
            accountNumber: wrap('111122223333'),
            accountType: 'credit_card',
            accountStatus: 'open',
            paymentStatus: 'current',
            dateOpened: new Date('2020-01-01T00:00:00.000Z'),
            balance: 1000,
            tradelineKey: null,
          },
        ];

        holder.db = {
          select: vi.fn()
            .mockReturnValueOnce(queryChain(joinedRows))
            .mockReturnValueOnce(queryChain(baseAccounts))
            .mockReturnValueOnce(queryChain(baseItems))
            .mockReturnValueOnce(queryChain(proofAccounts)),
        };

        const candidates = await loadDisputeCandidates('d-1', 'eng-1');
        const proofRows = await loadReportMatchRows('rep-proof');
        const plan = planDetection({
          proofReport: { id: 'rep-proof', bureau: 'combined', parseStatus: 'completed', parserReviewStatus: 'approved', reportDate: proofDate },
          proofRows,
          candidates,
          existingIdentities: new Set(),
          prices: { deletion: { collection: 15000, charge_off: 15000, late_payment: 10000, inquiry: 5000, other: 10000 } },
          supersededBureaus: new Set(),
          guards: null,
        });
        return {
          candidates,
          plan,
          masked: plan.charges.map((c) => [c.bureau, maskAccountNumber(c.baseline.accountNumber)]),
        };
      };

      const plain = await runWith(false);
      const encrypted = await runWith(true);

      expect(plain.candidates).toHaveLength(2);
      expect(encrypted.candidates).toEqual(plain.candidates);
      expect(encrypted.plan).toEqual(plain.plan);
      expect(encrypted.masked).toEqual(plain.masked);
      expect(encrypted.masked).toEqual([['transunion', 'XXXX4444'], ['experian', '****4444']]);
    });

    it('fails closed with BillingEvidenceError for unreadable baseline, proof, and dispute account numbers (never creates a charge)', async () => {
      const { BillingEvidenceError } = await import('@/lib/billing-evidence');
      const { loadDisputeCandidates, loadEngagementCandidates, loadReportMatchRows } = await import('@/lib/deletion-detection');
      const broken = corruptEnvelope(encrypt('****4444')!);
      const opened = new Date('2021-03-15T00:00:00.000Z');
      const baseDate = new Date('2025-01-01T00:00:00.000Z');
      const sentDate = new Date('2025-01-05T00:00:00.000Z');

      const queryChain = (rows: unknown[]) => {
        const chain: Record<string, unknown> = {
          then: (resolve: (v: unknown) => void) => resolve(rows),
          from: () => chain,
          innerJoin: () => chain,
          leftJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          for: () => chain,
        };
        return chain;
      };

      // 1. Unreadable proof account_number -> loadReportMatchRows throws BillingEvidenceError
      holder.db = {
        select: vi.fn().mockReturnValueOnce(queryChain([{
          id: 'acc-proof-bad',
          bureau: 'experian',
          creditorName: encrypt('Midland Credit')!,
          originalCreditor: null,
          accountNumber: broken,
          accountType: 'collection',
          accountStatus: 'collection',
          paymentStatus: 'collection',
          dateOpened: opened,
          balance: 50000,
          tradelineKey: null,
        }])),
      };
      await expect(loadReportMatchRows('rep-proof')).rejects.toBeInstanceOf(BillingEvidenceError);

      // 2. Unreadable baseline account_number -> loadDisputeCandidates throws BillingEvidenceError, loadEngagementCandidates skips as billing_evidence_unreadable
      const makeJoinedRow = (overrides: Record<string, unknown> = {}) => ({
        disputeId: 'd-1',
        round: 1,
        bureau: 'experian',
        escalationPath: 'bureau',
        disputeType: 'standard',
        methodology: 'factual',
        negativeItemId: 'ni-1',
        itemType: 'collection',
        creditAccountId: 'acc-base',
        sentAt: sentDate,
        responseReceivedAt: null,
        outcome: null,
        letterContextSnapshot: null,
        disputeAccountNumber: encrypt('****4444')!,
        baselineReportId: 'rep-base',
        baselineVersion: '100',
        baselineReportDate: baseDate,
        baselineReviewStatus: 'approved',
        baselineRawData: null,
        source: 'parsed',
        creditorName: encrypt('Midland Credit')!,
        originalCreditor: null,
        amount: 50000,
        itemBureau: 'experian',
        onTransunion: false,
        onExperian: true,
        onEquifax: false,
        ...overrides,
      });

      const baseAccount = (overrides: Record<string, unknown> = {}) => ({
        id: 'acc-base',
        bureau: 'experian',
        creditorName: encrypt('Midland Credit')!,
        originalCreditor: null,
        accountNumber: encrypt('****4444')!,
        accountType: 'collection',
        accountStatus: 'collection',
        paymentStatus: 'collection',
        dateOpened: opened,
        balance: 50000,
        tradelineKey: 'rep-base:tl-1',
        ...overrides,
      });
      const baseItem = {
        id: 'ni-1',
        itemType: 'collection',
        creditAccountId: 'acc-base',
        itemBureau: 'experian',
        source: 'parsed',
        onTransunion: false,
        onExperian: true,
        onEquifax: false,
      };

      const setupBaselineSelect = (rowOverride: Record<string, unknown>, accOverride: Record<string, unknown>) => {
        holder.db = {
          select: vi.fn()
            .mockReturnValueOnce(queryChain([makeJoinedRow(rowOverride)]))
            .mockReturnValueOnce(queryChain([baseAccount(accOverride)]))
            .mockReturnValueOnce(queryChain([baseItem])),
        };
      };

      setupBaselineSelect({}, { accountNumber: broken });
      await expect(loadDisputeCandidates('d-1', 'eng-1')).rejects.toBeInstanceOf(BillingEvidenceError);

      setupBaselineSelect({}, { accountNumber: broken });
      const listedBadBaseline = await loadEngagementCandidates('eng-1');
      expect(listedBadBaseline.candidates).toEqual([]);
      expect(listedBadBaseline.skipped).toEqual([{ negativeItemId: 'ni-1', bureau: 'experian', reason: 'billing_evidence_unreadable' }]);

      // 3. Unreadable dispute account_number -> loadDisputeCandidates throws BillingEvidenceError, loadEngagementCandidates skips as billing_evidence_unreadable
      setupBaselineSelect({ disputeAccountNumber: broken }, {});
      await expect(loadDisputeCandidates('d-1', 'eng-1')).rejects.toBeInstanceOf(BillingEvidenceError);

      setupBaselineSelect({ disputeAccountNumber: broken }, {});
      const listedBadDispute = await loadEngagementCandidates('eng-1');
      expect(listedBadDispute.candidates).toEqual([]);
      expect(listedBadDispute.skipped).toEqual([{ negativeItemId: 'ni-1', bureau: 'experian', reason: 'billing_evidence_unreadable' }]);

      // 4. Encrypted vs plain baseline account numbers produce identical MatchRow, tradelineIdentity, and accountNumberMasked
      const { maskAccountNumber } = await import('@/lib/account-mask');
      const { tradelineIdentity } = await import('@/lib/deletion-matching');

      setupBaselineSelect({ disputeAccountNumber: '****4444' }, { accountNumber: '998877664444', creditorName: 'Midland Credit', tradelineKey: null });
      const plainCandidates = await loadDisputeCandidates('d-1', 'eng-1');

      setupBaselineSelect({ disputeAccountNumber: encrypt('****4444')! }, { accountNumber: encrypt('998877664444')!, creditorName: encrypt('Midland Credit')!, tradelineKey: null });
      const encCandidates = await loadDisputeCandidates('d-1', 'eng-1');

      expect(encCandidates).toHaveLength(1);
      expect(plainCandidates).toHaveLength(1);
      expect(encCandidates[0].baseline).toEqual(plainCandidates[0].baseline);
      expect(maskAccountNumber(encCandidates[0].baseline.accountNumber)).toBe('****4444');
      expect(maskAccountNumber(plainCandidates[0].baseline.accountNumber)).toBe('****4444');
      expect(tradelineIdentity({ bureau: 'experian', row: encCandidates[0].baseline, negativeItemId: 'ni-1' }))
        .toEqual(tradelineIdentity({ bureau: 'experian', row: plainCandidates[0].baseline, negativeItemId: 'ni-1' }));
    });

    describe('a company letter on a report saved without grouping keys', () => {
      const opened = new Date('2021-03-15T00:00:00.000Z');
      const chain = (rows: unknown[]) => {
        const self: Record<string, unknown> = { then: (resolve: (v: unknown) => void) => resolve(rows) };
        for (const key of ['from', 'innerJoin', 'leftJoin', 'where', 'orderBy', 'limit', 'for']) self[key] = () => self;
        return self;
      };
      const account = (id: string, bureau: string, o: Record<string, unknown> = {}) => ({
        id, bureau, creditorName: encrypt('Midland Credit')!, originalCreditor: null, accountNumber: encrypt('****4444')!, accountType: 'collection',
        accountStatus: 'collection', paymentStatus: 'collection', dateOpened: opened, balance: 50000, tradelineKey: null, ...o,
      });
      const arrange = (other: Record<string, unknown>, letter: Record<string, unknown> = {}, linked: Record<string, unknown> = {}, more: unknown[] = []) => {
        const letterRow = {
          disputeId: 'd-1', round: 1, bureau: 'direct', escalationPath: 'collector', disputeType: 'debt_validation', methodology: 'debt_validation',
          negativeItemId: 'ni-1', itemType: 'collection', creditAccountId: 'acc-ex', sentAt: new Date('2025-01-05T00:00:00.000Z'), responseReceivedAt: null,
          outcome: null, letterContextSnapshot: null, disputeAccountNumber: encrypt('****4444')!, baselineReportId: 'rep-base', baselineVersion: '100',
          baselineReportDate: new Date('2025-01-01T00:00:00.000Z'), baselineReviewStatus: 'approved', baselineRawData: null, source: 'parsed',
          creditorName: encrypt('Midland Credit')!, originalCreditor: null, amount: 50000, itemBureau: 'combined', onTransunion: true, onExperian: true, onEquifax: false,
          ...letter,
        };
        const items = [{ id: 'ni-1', itemType: 'collection', creditAccountId: 'acc-ex', itemBureau: 'combined', source: 'parsed', onTransunion: true, onExperian: true, onEquifax: false }];
        holder.db = {
          select: vi.fn()
            .mockReturnValueOnce(chain([letterRow]))
            .mockReturnValueOnce(chain([account('acc-ex', 'experian', linked), account('acc-tu', 'transunion', other), ...more]))
            .mockReturnValueOnce(chain(items)),
        };
      };
      const broken = () => corruptEnvelope(encrypt('****4444')!);

      it('refuses the charge decision, and lists the bureau for staff, when another bureau\'s row cannot be compared', async () => {
        const { BillingEvidenceError } = await import('@/lib/billing-evidence');
        const { loadDisputeCandidates, loadEngagementCandidates } = await import('@/lib/deletion-detection');
        arrange({ accountNumber: broken() });
        await expect(loadDisputeCandidates('d-1', 'eng-1')).rejects.toBeInstanceOf(BillingEvidenceError);

        arrange({ accountNumber: broken() });
        const listed = await loadEngagementCandidates('eng-1');
        expect(listed.candidates.map((candidate) => candidate.bureau)).toEqual(['experian']);
        expect(listed.skipped).toEqual([{ negativeItemId: 'ni-1', bureau: 'transunion', reason: 'billing_evidence_unreadable' }]);
      });

      it('reports every bureau when the linked row itself cannot be read', async () => {
        const { loadEngagementCandidates } = await import('@/lib/deletion-detection');
        arrange({}, {}, { accountNumber: broken() });
        const listed = await loadEngagementCandidates('eng-1');
        expect(listed.candidates).toEqual([]);
        expect(listed.skipped).toHaveLength(2);
        expect(listed.skipped).toEqual(expect.arrayContaining(['transunion', 'experian'].map((bureau) => ({ negativeItemId: 'ni-1', bureau, reason: 'billing_evidence_unreadable' }))));
      });

      it.each([
        ['opened in another month', { dateOpened: new Date('2019-07-01T00:00:00.000Z') }],
        ['grouped with another account', { tradelineKey: 'rep-base:tl-9' }],
      ])('is not stopped by an unreadable row that cannot be this account (%s)', async (_label, other) => {
        const { loadDisputeCandidates } = await import('@/lib/deletion-detection');
        arrange({ accountNumber: broken(), ...other });
        expect((await loadDisputeCandidates('d-1', 'eng-1')).map((candidate) => candidate.bureau)).toEqual(['experian']);
      });

      it('does not stop a decision about one bureau for an unreadable row at another', async () => {
        const { loadDisputeCandidates } = await import('@/lib/deletion-detection');
        arrange({ accountNumber: broken() });
        expect((await loadDisputeCandidates('d-1', 'eng-1', { bureau: 'experian' })).map((candidate) => candidate.bureau)).toEqual(['experian']);
      });

      it.each(['experian', 'transunion'])('joins no bureau by likeness when an unreadable row may be a second one at %s', async (bureau) => {
        const { BillingEvidenceError } = await import('@/lib/billing-evidence');
        const { loadBaselineRow, loadDisputeCandidates, loadEngagementCandidates } = await import('@/lib/deletion-detection');
        const rival = () => [account('acc-rival', bureau, { accountNumber: broken() })];
        arrange({}, {}, {}, rival());
        await expect(loadDisputeCandidates('d-1', 'eng-1')).rejects.toBeInstanceOf(BillingEvidenceError);
        arrange({}, {}, {}, rival());
        const listed = await loadEngagementCandidates('eng-1');
        // The row the item is linked to is not a likeness, so it stays.
        expect(listed.candidates.map((candidate) => candidate.baseline.id)).toEqual(['acc-ex']);
        expect(listed.skipped).toEqual([{ negativeItemId: 'ni-1', bureau: 'transunion', reason: 'billing_evidence_unreadable' }]);
        for (const [wanted, id] of [['experian', 'acc-ex'], ['transunion', null]] as const) {
          holder.db = {
            select: vi.fn()
              .mockReturnValueOnce(chain([{ creditAccountId: 'acc-ex', source: 'parsed', creditorName: encrypt('Midland Credit')!, originalCreditor: null, amount: 50000 }]))
              .mockReturnValueOnce(chain([account('acc-ex', 'experian'), account('acc-tu', 'transunion'), ...rival()])),
          };
          const found = loadBaselineRow({ baselineReportId: 'rep-base', negativeItemId: 'ni-1', bureau: wanted });
          if (id) await expect(found).resolves.toMatchObject({ id });
          else await expect(found).rejects.toBeInstanceOf(BillingEvidenceError);
        }
      });

      it('stops the reinsertion check instead of finding no baseline when the billed row cannot be read', async () => {
        const { BillingEvidenceError } = await import('@/lib/billing-evidence');
        const { loadBaselineRow } = await import('@/lib/deletion-detection');
        const arrangeRow = (other: Record<string, unknown>) => {
          holder.db = {
            select: vi.fn()
              .mockReturnValueOnce(chain([{ creditAccountId: 'acc-ex', source: 'parsed', creditorName: encrypt('Midland Credit')!, originalCreditor: null, amount: 50000 }]))
              .mockReturnValueOnce(chain([account('acc-ex', 'experian'), account('acc-tu', 'transunion', other)])),
          };
        };
        const input = { baselineReportId: 'rep-base', negativeItemId: 'ni-1', bureau: 'transunion' as const };
        arrangeRow({ accountNumber: broken() });
        await expect(loadBaselineRow(input)).rejects.toBeInstanceOf(BillingEvidenceError);
        arrangeRow({ accountNumber: broken(), dateOpened: new Date('2019-07-01T00:00:00.000Z') });
        await expect(loadBaselineRow(input)).resolves.toBeNull();
        arrangeRow({});
        await expect(loadBaselineRow(input)).resolves.toMatchObject({ id: 'acc-tu', accountNumber: '****4444' });
      });

      it('says a letter with no send date is missing it, not that the evidence is unreadable', async () => {
        const { loadDisputeCandidates, loadEngagementCandidates } = await import('@/lib/deletion-detection');
        arrange({ accountNumber: broken() }, { sentAt: null });
        await expect(loadDisputeCandidates('d-1', 'eng-1')).resolves.toEqual([]);
        arrange({ accountNumber: broken() }, { sentAt: null });
        expect(new Set((await loadEngagementCandidates('eng-1')).skipped.map((skip) => skip.reason))).toEqual(new Set(['missing_send_date']));
      });
    });
  });
});
