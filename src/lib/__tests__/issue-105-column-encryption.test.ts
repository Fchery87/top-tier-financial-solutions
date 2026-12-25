// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { and, isNull, sql } from 'drizzle-orm';
import {
  bureauDiscrepancies,
  clients,
  creditAccounts,
  creditReports,
  deletionCharges,
  disputes,
  evidencePackets,
  findingReviews,
  inquiryDisputes,
  itemCorrections,
  negativeItems,
  personalInfoDisputes,
} from '@/db/schema';
import { decrypt, encrypt, isCiphertextValue } from '@/lib/encryption';
import { createTableDb } from '@/__tests__/fixtures/table-db';

const KEY_1 = '11'.repeat(32);
const KEY_2 = '22'.repeat(32);
const UNREADABLE_V3 = `v3:missing_key:${'a'.repeat(24)}:${'b'.repeat(32)}:${'c'.repeat(32)}`;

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

function restoreEnv() {
  if (originalEnv.keyring === undefined) delete process.env.ENCRYPTION_KEYRING;
  else process.env.ENCRYPTION_KEYRING = originalEnv.keyring;
  if (originalEnv.activeKeyId === undefined) delete process.env.ENCRYPTION_ACTIVE_KEY_ID;
  else process.env.ENCRYPTION_ACTIVE_KEY_ID = originalEnv.activeKeyId;
  if (originalEnv.legacyKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = originalEnv.legacyKey;
}

const holder = vi.hoisted(() => ({ db: null as unknown, portalUser: { id: 'user-1' } as { id: string } | null }));
vi.mock('@/db/client', () => ({ db: new Proxy({}, { get: (_t, key) => (holder.db as Record<string | symbol, unknown>)[key] }) }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: async () => ({ id: 'staff-1', email: 'staff@example.com' }) }));
vi.mock('@/lib/portal-session', () => ({ getPortalSessionUser: async () => holder.portalUser }));
vi.mock('@/lib/portal/client', () => ({ findPortalClientId: async () => 'client-1' }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: async () => undefined }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: async () => undefined }));

beforeAll(() => {
  setKeyring('k1', { k1: KEY_1 });
});

afterAll(() => {
  restoreEnv();
});

describe('Issue #105 column encryption (a)-(h)', () => {
  beforeEach(() => {
    setKeyring('k1', { k1: KEY_1 });
    holder.portalUser = { id: 'user-1' };
  });

  // (a) item_corrections original_value and corrected_value
  describe('(a) item_corrections', () => {
    it('encrypts originalValue and correctedValue on write and reads plain and encrypted rows identically', async () => {
      const inserted: Array<Record<string, unknown>> = [];
      const store = createTableDb((table, rows) => rows);
      const originalInsert = store.db.insert;
      store.db.insert = ((table: unknown) => {
        if (table === itemCorrections) {
          return {
            values: async (vals: Record<string, unknown>) => {
              inserted.push(vals);
              store.tables.set(itemCorrections, [...(store.tables.get(itemCorrections) ?? []), vals]);
            },
          };
        }
        return originalInsert();
      }) as typeof store.db.insert;
      holder.db = store.db;

      store.tables.set(creditReports, [{ id: 'rep-1', clientId: 'client-1' }]);
      store.tables.set(creditAccounts, [{
        id: 'acc-1',
        clientId: 'client-1',
        creditReportId: 'rep-1',
        creditorName: encrypt('Orig Bank'),
        accountNumber: '1234567890',
        balance: 500,
      }]);
      store.tables.set(itemCorrections, []);

      const { saveCorrection, loadCorrections } = await import('@/lib/report-view/corrections-store');
      const { loadLiveCorrections } = await import('@/lib/report-view/effective-items');

      const saved = await saveCorrection({
        clientId: 'client-1',
        creditReportId: 'rep-1',
        targetKind: 'credit_account',
        targetId: 'acc-1',
        field: 'creditor_name',
        value: 'Corrected Bank',
        reason: 'Parser typo',
        actorUserId: 'staff-1',
        now: new Date('2026-12-20T00:00:00Z'),
      });
      expect(saved.result).toBe('saved');
      expect(inserted).toHaveLength(1);
      expect(String(inserted[0].originalValue)).not.toContain('Orig Bank');
      expect(String(inserted[0].correctedValue)).not.toContain('Corrected Bank');
      expect(isCiphertextValue(inserted[0].originalValue)).toBe(true);
      expect(isCiphertextValue(inserted[0].correctedValue)).toBe(true);
      expect(decrypt(String(inserted[0].originalValue))).toBe('Orig Bank');
      expect(decrypt(String(inserted[0].correctedValue))).toBe('Corrected Bank');

      // Add a legacy plain row beside the encrypted row and verify both read back cleanly.
      const plainRow = {
        id: 'corr-plain',
        clientId: 'client-1',
        creditReportId: 'rep-1',
        targetKind: 'credit_account',
        targetId: 'acc-1',
        field: 'balance',
        originalValue: '500',
        correctedValue: '250',
        reason: 'Legacy plain',
        createdById: 'staff-1',
        createdAt: new Date('2026-12-19T00:00:00Z'),
        supersededAt: null,
      };
      store.tables.set(itemCorrections, [plainRow, inserted[0]]);

      const loaded = await loadCorrections('client-1', 'rep-1');
      expect(loaded.map((r) => [r.field, r.originalValue, r.correctedValue])).toEqual([
        ['balance', '500', '250'],
        ['creditor_name', 'Orig Bank', 'Corrected Bank'],
      ]);

      const live = await loadLiveCorrections([{ kind: 'credit_account', id: 'acc-1' }]);
      expect(live.get('credit_account:acc-1')?.map((r) => [r.field, r.originalValue, r.correctedValue])).toEqual([
        ['balance', '500', '250'],
        ['creditor_name', 'Orig Bank', 'Corrected Bank'],
      ]);
    });

    it('fails closed when an item_corrections value cannot be decrypted', async () => {
      const store = createTableDb();
      holder.db = store.db;
      store.tables.set(itemCorrections, [{
        id: 'corr-bad',
        clientId: 'client-1',
        creditReportId: 'rep-1',
        targetKind: 'credit_account',
        targetId: 'acc-1',
        field: 'creditor_name',
        originalValue: UNREADABLE_V3,
        correctedValue: encrypt('Corrected Bank'),
        reason: 'Broken',
        createdById: 'staff-1',
        createdAt: new Date(),
        supersededAt: null,
      }]);

      const { loadCorrections } = await import('@/lib/report-view/corrections-store');
      const { loadLiveCorrections } = await import('@/lib/report-view/effective-items');

      await expect(loadCorrections('client-1', 'rep-1')).rejects.toThrow();
      await expect(loadLiveCorrections([{ kind: 'credit_account', id: 'acc-1' }])).rejects.toThrow();
    });
  });

  // (b) disputes.letter_context_snapshot: inner sensitive fields only
  describe('(b) disputes.letter_context_snapshot', () => {
    it('encrypts sensitive inner fields while keeping id, kind, bureau, itemType, reasonCodes and SQL strpos searchable', async () => {
      const { buildLetterContextSnapshot } = await import('@/lib/dispute-draft-generator');
      const { buildLetterLintContextForDispute } = await import('@/lib/letter-lint-context');
      const { snapshotItemIds } = await import('@/lib/disputes/dunning-notice');

      const raw = buildLetterContextSnapshot({
        reasonCodes: ['inaccurate_reporting'],
        items: [{
          id: 'item-uuid-1234',
          kind: 'tradeline',
          bureau: 'experian',
          creditorName: 'Secret Creditor LLC',
          originalCreditor: 'Original Lender Inc',
          accountNumber: '4111222233339876',
          itemType: 'collection',
          amount: 1450,
          dateReported: '2026-10-15T00:00:00.000Z',
          bureauTemplate: 'first_dispute',
        }],
      });

      // Sensitive inner fields must be encrypted (assert ciphertext shape + decrypted equality, never random hex substring checks).
      const parsedRaw = JSON.parse(raw);
      expect(isCiphertextValue(parsedRaw.items[0].creditorName)).toBe(true);
      expect(isCiphertextValue(parsedRaw.items[0].originalCreditor)).toBe(true);
      expect(isCiphertextValue(parsedRaw.items[0].accountNumber)).toBe(true);
      expect(isCiphertextValue(parsedRaw.items[0].amount)).toBe(true);
      expect(isCiphertextValue(parsedRaw.items[0].dateReported)).toBe(true);
      expect(decrypt(parsedRaw.items[0].creditorName)).toBe('Secret Creditor LLC');
      expect(decrypt(parsedRaw.items[0].originalCreditor)).toBe('Original Lender Inc');
      expect(decrypt(parsedRaw.items[0].accountNumber)).toBe('****9876');
      expect(decrypt(parsedRaw.items[0].amount)).toBe('1450');
      expect(decrypt(parsedRaw.items[0].dateReported)).toBe('2026-10-15T00:00:00.000Z');

      // Non-sensitive structure and SQL strpos pattern `"id":"<uuid>"` MUST remain plain and searchable.
      expect(raw).toContain('"id":"item-uuid-1234"');
      expect(raw).toContain('"kind":"tradeline"');
      expect(raw).toContain('"bureau":"experian"');
      expect(raw).toContain('"itemType":"collection"');
      expect(raw).toContain('"bureauTemplate":"first_dispute"');
      expect(raw).toContain('"inaccurate_reporting"');
      expect(snapshotItemIds(raw)).toEqual(['item-uuid-1234']);

      // Simulate SQL strpos(disputes.letter_context_snapshot, '"id":"' || negative_items.id || '"') > 0
      const expr = and(isNull(disputes.negativeItemId), sql`strpos(${disputes.letterContextSnapshot}, '"id":"' || ${negativeItems.id} || '"') > 0`);
      const rendered = new PgDialect().sqlToQuery(expr!);
      expect(rendered.sql).toContain('strpos');
      expect(raw.indexOf(`"id":"item-uuid-1234"`)).toBeGreaterThan(-1);

      // Reader returns the same lint context for encrypted snapshot and legacy plain snapshot.
      const plainSnapshot = JSON.stringify({
        version: 1,
        reasonCodes: ['inaccurate_reporting'],
        identityTheftFlag: false,
        items: [{
          id: 'item-uuid-1234',
          kind: 'tradeline',
          bureau: 'experian',
          creditorName: 'Secret Creditor LLC',
          originalCreditor: 'Original Lender Inc',
          accountNumber: '****9876',
          itemType: 'collection',
          amount: 1450,
          dateReported: '2026-10-15T00:00:00.000Z',
          bureauTemplate: 'first_dispute',
        }],
      });

      const fromEncrypted = buildLetterLintContextForDispute({ reasonCodes: ['inaccurate_reporting'], letterContextSnapshot: raw });
      const fromPlain = buildLetterLintContextForDispute({ reasonCodes: ['inaccurate_reporting'], letterContextSnapshot: plainSnapshot });
      expect(fromEncrypted).toEqual(fromPlain);
      expect(fromEncrypted.items[0]).toMatchObject({
        creditorName: 'Secret Creditor LLC',
        originalCreditor: 'Original Lender Inc',
        accountNumber: '****9876',
        amount: 1450,
      });

      // Undecryptable creditorName inside snapshot fails closed (creditorUnverifiable: true).
      const unreadableSnapshot = JSON.stringify({
        version: 1,
        reasonCodes: ['inaccurate_reporting'],
        items: [{ id: 'item-1', kind: 'tradeline', creditorName: UNREADABLE_V3 }],
      });
      const failed = buildLetterLintContextForDispute({ reasonCodes: ['inaccurate_reporting'], letterContextSnapshot: unreadableSnapshot });
      expect(failed.creditorUnverifiable).toBe(true);
    });
  });

  // (c) disputes.letter_content & dispute_letter_revisions.content (prefix/double-encryption/undecryptable)
  describe('(c) letter_content & dispute_letter_revisions.content', () => {
    it('never double-encrypts ciphertext and never misreads plain letters starting with v2:/v3:', async () => {
      const { encryptLetterContent, readableLetterContent } = await import('@/lib/db-encryption');

      const v3Plain = 'v3: Dear Equifax,\r\nPlease verify my account.';
      const v2Plain = 'v2: Follow-up letter\r\nLine 2.';

      expect(readableLetterContent(v3Plain)).toBe(v3Plain);
      expect(readableLetterContent(v2Plain)).toBe(v2Plain);

      const encV3 = encryptLetterContent(v3Plain);
      expect(encV3).not.toBe(v3Plain);
      expect(isCiphertextValue(encV3)).toBe(true);
      expect(readableLetterContent(encV3)).toBe(v3Plain);

      // Passing already-encrypted ciphertext does NOT double-encrypt.
      expect(encryptLetterContent(encV3)).toBe(encV3);
      expect(readableLetterContent(encryptLetterContent(encV3))).toBe(v3Plain);

      // Undecryptable ciphertext throws rather than returning placeholder or ciphertext.
      expect(() => readableLetterContent(UNREADABLE_V3)).toThrow();
      expect(readableLetterContent(null)).toBeNull();
    });

    it('treats a truncated v3 envelope as unreadable across readers and refuses to re-encrypt it', async () => {
      const {
        encryptLetterContent,
        readableLetterContent,
        readableOptionalLetterContent,
        readableFindingText,
        readableMatchSignals,
        readableAccountRemarks,
        readableCharge,
        readableCreditorName,
        readableReportHtml,
        decryptSnapshotItem,
        DECRYPTION_FAILED,
      } = await import('@/lib/db-encryption');

      const truncatedV3 = encrypt('Secret letter text')!.slice(0, -1);
      const prose = 'v3: see note';

      expect(readableLetterContent(prose)).toBe(prose);
      expect(readableOptionalLetterContent(prose)).toBe(prose);
      expect(readableFindingText(prose)).toBe(prose);

      expect(() => readableLetterContent(truncatedV3)).toThrow();
      expect(readableOptionalLetterContent(truncatedV3)).toBeNull();
      expect(() => readableFindingText(truncatedV3)).toThrow();
      expect(() => readableMatchSignals(truncatedV3)).toThrow();
      expect(readableAccountRemarks(truncatedV3)).toBeNull();
      expect(() => readableCharge({ creditorName: truncatedV3 })).toThrow();
      expect(readableCreditorName(truncatedV3)).toBeNull();
      expect(() => readableReportHtml(truncatedV3)).toThrow();
      expect(decryptSnapshotItem({ creditorName: truncatedV3, amount: truncatedV3 })).toEqual({
        creditorName: DECRYPTION_FAILED,
        amount: undefined,
      });
      expect(() => encryptLetterContent(truncatedV3)).toThrow();
      // Envelope-shaped, but not sealed with a key we hold.
      expect(() => encryptLetterContent(UNREADABLE_V3)).toThrow();
    });

    it('isolates an unreadable letter on GET /api/portal/letters so healthy letters still load and refuses approving the bad one', async () => {
      const store = createTableDb();
      holder.db = store.db;
      const truncatedV3 = encrypt('Damaged letter body')!.slice(0, -1);
      const goodLetter1 = encrypt('Dear Experian, please verify Account One.')!;
      const goodLetter2 = 'v3: see note';
      store.tables.set(disputes, [
        {
          id: 'disp-bad',
          clientId: 'client-1',
          bureau: 'experian',
          round: 1,
          status: 'draft',
          creditorName: encrypt('Acme Bank'),
          letterContent: truncatedV3,
          createdAt: new Date('2026-12-20T00:00:00Z'),
        },
        {
          id: 'disp-good-1',
          clientId: 'client-1',
          bureau: 'equifax',
          round: 1,
          status: 'draft',
          creditorName: encrypt('Good Bank 1'),
          letterContent: goodLetter1,
          createdAt: new Date('2026-12-20T01:00:00Z'),
        },
        {
          id: 'disp-good-2',
          clientId: 'client-1',
          bureau: 'transunion',
          round: 1,
          status: 'draft',
          creditorName: encrypt('Good Bank 2'),
          letterContent: goodLetter2,
          createdAt: new Date('2026-12-20T02:00:00Z'),
        },
      ]);
      const { GET } = await import('@/app/api/portal/letters/route');
      const res = await GET();
      expect(res.status).toBe(200);
      const rawText = await res.text();
      expect(rawText).not.toContain(truncatedV3);
      expect(rawText).not.toContain('decryption-failed');
      const body = JSON.parse(rawText);
      expect(body.letters).toHaveLength(3);
      const bad = body.letters.find((l: { dispute_id: string }) => l.dispute_id === 'disp-bad');
      const g1 = body.letters.find((l: { dispute_id: string }) => l.dispute_id === 'disp-good-1');
      const g2 = body.letters.find((l: { dispute_id: string }) => l.dispute_id === 'disp-good-2');
      expect(bad).toMatchObject({ dispute_id: 'disp-bad', letter_content: null, letter_unreadable: true });
      expect(g1).toMatchObject({ dispute_id: 'disp-good-1', letter_content: 'Dear Experian, please verify Account One.', letter_unreadable: false });
      expect(g2).toMatchObject({ dispute_id: 'disp-good-2', letter_content: 'v3: see note', letter_unreadable: false });

      // Refuses approval of the unreadable letter on the server without writing anything.
      const { POST: approvePost } = await import('@/app/api/portal/letters/approve/route');
      const approveRes = await approvePost(new NextRequest('http://localhost/api/portal/letters/approve', {
        method: 'POST',
        body: JSON.stringify({ dispute_id: 'disp-bad', signature_text: 'Pat Client' }),
      }));
      expect(approveRes.status).toBe(409);
      const approveBody = await approveRes.json();
      expect(approveBody.error).toMatch(/cannot be approved/i);
      expect(store.updates).toHaveLength(0);
    });
  });

  // (d) disputes.cited_findings & finding_reviews.finding_text + finding_text_hash
  describe('(d) cited_findings & finding_reviews', () => {
    it('encrypts citedFindings on write and reads plain and encrypted identically, failing closed on undecryptable', async () => {
      const { encryptCitedFindings } = await import('@/lib/db-encryption');
      const { citedInChain } = await import('@/lib/new-facts');

      const findings = ['TransUnion reports balance $900 while Experian reports $500.'];
      const plainJson = JSON.stringify(findings);
      const encrypted = encryptCitedFindings(plainJson);

      expect(encrypted).not.toContain('$900');
      expect(isCiphertextValue(encrypted)).toBe(true);
      expect(encryptCitedFindings(encrypted)).toBe(encrypted);

      expect(citedInChain([{ citedFindings: encrypted }])).toEqual(citedInChain([{ citedFindings: plainJson }]));
      expect(() => citedInChain([{ citedFindings: UNREADABLE_V3 }])).toThrow();
      expect(() => citedInChain([{ citedFindings: encrypted!.slice(0, -1) }])).toThrow();
    });

    it('declares finding_reviews_item_text_idx as a partial unique index for unhashed rows only', () => {
      const config = getTableConfig(findingReviews);
      const textIdx = config.indexes.find((idx) => idx.config.name === 'finding_reviews_item_text_idx');
      const hashIdx = config.indexes.find((idx) => idx.config.name === 'finding_reviews_item_hash_idx');
      expect(textIdx?.config.unique).toBe(true);
      expect(textIdx?.config.where).toBeDefined();
      const whereSql = new PgDialect().sqlToQuery(textIdx!.config.where!).sql;
      expect(whereSql.toLowerCase()).toBe('"finding_reviews"."finding_text_hash" is null');
      expect(hashIdx?.config.unique).toBe(true);
    });

    it('matches finding_reviews across legacy plain rows, active-key rows, and old-key rows without duplicates', async () => {
      const { computeFindingTextHash, computeFindingTextHashes } = await import('@/lib/encryption');
      const { saveFindingReview } = await import('@/lib/finding-reviews-store');

      const findingText = 'The account is reported as charge_off but shows a scheduled payment of $45.00.';
      const h1 = computeFindingTextHash(findingText);
      expect(h1).toMatch(/^h1:k1:[a-f0-9]{64}$/);

      // In-memory store that evaluates SQL WHERE on finding_reviews rows.
      const rows: Array<Record<string, unknown>> = [{
        id: 'rev-legacy',
        clientId: 'client-1',
        negativeItemId: 'item-1',
        findingText, // legacy plain text
        findingTextHash: null,
        decision: 'dropped',
        decidedById: 'staff-0',
        decidedAt: new Date('2026-11-01T00:00:00Z'),
      }];

      const store = createTableDb((table, tableRows, where) => {
        if (table !== findingReviews) return tableRows;
        return tableRows.filter((row) => {
          if (where.sql.includes('"finding_reviews"."id" =')) {
            return row.id === where.params[0];
          }
          if (where.sql.includes('"finding_reviews"."negative_item_id" =')) {
            const itemId = where.params[0];
            if (row.negativeItemId !== itemId) return false;
            if (where.sql.includes('"finding_reviews"."finding_text_hash"')) {
              const hashMatch = row.findingTextHash !== null && where.params.includes(row.findingTextHash);
              const plainMatch = row.findingTextHash === null && where.params.includes(row.findingText);
              return hashMatch || plainMatch;
            }
          }
          return true;
        });
      });
      store.tables.set(negativeItems, [{ id: 'item-1', clientId: 'client-1' }]);
      store.tables.set(findingReviews, rows);
      const baseInsert = store.db.insert;
      store.db.insert = ((table: unknown) => {
        if (table === findingReviews) {
          return {
            values: (vals: Record<string, unknown>) => ({
              onConflictDoUpdate: async () => {
                rows.push(vals);
              },
            }),
          };
        }
        return baseInsert();
      }) as typeof store.db.insert;
      holder.db = store.db;

      // Upsert against the legacy plain row updates it in place (encrypts text + fills hash), NO duplicate created!
      await saveFindingReview({
        clientId: 'client-1',
        negativeItemId: 'item-1',
        findingText,
        decision: 'approved',
        actorUserId: 'staff-1',
        now: new Date('2026-12-20T00:00:00Z'),
      });

      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe('rev-legacy');
      expect(rows[0].decision).toBe('approved');
      expect(rows[0].findingTextHash).toBe(h1);
      expect(String(rows[0].findingText)).not.toContain('$45.00');
      expect(decrypt(String(rows[0].findingText))).toBe(findingText);

      // Rotate active key from k1 -> k2 (keeping k1 in keyring): lookup & upsert still find k1 row and upgrade it in place!
      setKeyring('k2', { k1: KEY_1, k2: KEY_2 });
      const hashes = computeFindingTextHashes(findingText);
      expect(hashes).toHaveLength(2);
      expect(hashes).toContain(h1);

      await saveFindingReview({
        clientId: 'client-1',
        negativeItemId: 'item-1',
        findingText,
        decision: 'dropped',
        actorUserId: 'staff-2',
        now: new Date('2026-12-21T00:00:00Z'),
      });

      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe('rev-legacy');
      expect(rows[0].decision).toBe('dropped');
      expect(String(rows[0].findingTextHash)).toMatch(/^h1:k2:/);
      expect(String(rows[0].findingText)).toMatch(/^v3:k2:/);
      expect(decrypt(String(rows[0].findingText))).toBe(findingText);
    });
  });

  it('replaces every duplicate of a finding, removing the others before writing the active hash', async () => {
    setKeyring('k2', { k1: KEY_1, k2: KEY_2 });
    const { computeFindingTextHashes } = await import('@/lib/encryption');
    const { saveFindingReview } = await import('@/lib/finding-reviews-store');
    const findingText = 'The account shows a scheduled payment.';
    const [activeHash, retiredHash] = computeFindingTextHashes(findingText);
    const rows: Array<Record<string, unknown>> = [
      { id: 'legacy', findingText, findingTextHash: null, decision: 'approved' },
      { id: 'active', findingText: encrypt(findingText), findingTextHash: activeHash, decision: 'dropped' },
      { id: 'retired', findingText: encrypt(findingText), findingTextHash: retiredHash, decision: 'approved' },
      { id: 'other', findingText: 'Another finding.', findingTextHash: null, decision: 'approved' },
    ].map((row) => ({ ...row, clientId: 'client-1', negativeItemId: 'item-1' }));
    const store = createTableDb((table, tableRows, where) => {
      if (table !== findingReviews) return tableRows;
      if (where.sql.startsWith('"finding_reviews"."id" =')) return tableRows.filter((row) => row.id === where.params[0]);
      return tableRows.filter((row) => (row.findingTextHash === null ? where.params.includes(row.findingText) : where.params.includes(row.findingTextHash)));
    });
    store.tables.set(negativeItems, [{ id: 'item-1', clientId: 'client-1' }]);
    store.tables.set(findingReviews, rows);
    const order: string[] = [];
    const update = store.db.update;
    holder.db = Object.assign(store.db, {
      update: (table: unknown) => { order.push('update'); return update(table); },
      delete: () => ({
        where: async (condition: Parameters<PgDialect['sqlToQuery']>[0]) => {
          order.push('delete');
          const { params } = new PgDialect().sqlToQuery(condition);
          store.tables.set(findingReviews, store.tables.get(findingReviews)!.filter((row) => !params.includes(row.id)));
        },
      }),
    });

    await saveFindingReview({ clientId: 'client-1', negativeItemId: 'item-1', findingText, decision: 'dropped', actorUserId: 'staff-1', now: new Date('2026-12-25T00:00:00Z') });

    expect(order).toEqual(['delete', 'update']);
    expect(store.tables.get(findingReviews)!.map((row) => [row.id, row.decision])).toEqual([['legacy', 'dropped'], ['other', 'approved']]);
    expect(store.tables.get(findingReviews)![0].findingTextHash).toBe(activeHash);
  });

  // (e) bureau_discrepancies text/value columns
  describe('(e) bureau_discrepancies', () => {
    it('encrypts all text/value columns on write and reads plain and encrypted rows identically', async () => {
      const { encryptBureauDiscrepancyData } = await import('@/lib/db-encryption');
      const plain = {
        id: 'disc-1',
        clientId: 'client-1',
        creditReportId: 'rep-1',
        discrepancyType: 'account_balance',
        field: 'balance',
        creditorName: 'Capital Bank',
        accountNumber: '****4444',
        valueTransunion: '$500.00',
        valueExperian: '$900.00',
        valueEquifax: null,
        severity: 'medium',
        isDisputable: true,
        disputeRecommendation: 'Objective cross-bureau mismatch. Dispute with TransUnion, Experian.',
        notes: 'Reviewed by specialist',
        resolvedAt: null,
      };
      const encrypted = encryptBureauDiscrepancyData(plain);
      expect(isCiphertextValue(encrypted.creditorName)).toBe(true);
      expect(decrypt(String(encrypted.creditorName))).toBe('Capital Bank');
      expect(isCiphertextValue(encrypted.accountNumber)).toBe(true);
      expect(decrypt(String(encrypted.accountNumber))).toBe('****4444');
      expect(isCiphertextValue(encrypted.valueTransunion)).toBe(true);
      expect(decrypt(String(encrypted.valueTransunion))).toBe('$500.00');
      expect(isCiphertextValue(encrypted.valueExperian)).toBe(true);
      expect(decrypt(String(encrypted.valueExperian))).toBe('$900.00');
      expect(encrypted.valueEquifax).toBeNull();
      expect(isCiphertextValue(encrypted.disputeRecommendation)).toBe(true);
      expect(decrypt(String(encrypted.disputeRecommendation))).toBe(plain.disputeRecommendation);
      expect(isCiphertextValue(encrypted.notes)).toBe(true);
      expect(decrypt(String(encrypted.notes))).toBe('Reviewed by specialist');

      // Double-encryption is prevented.
      expect(encryptBureauDiscrepancyData(encrypted)).toEqual(encrypted);

      // GET /api/workspace/disputes/discrepancies returns identical JSON for plain and encrypted rows.
      const store = createTableDb();
      holder.db = store.db;
      const { GET, POST } = await import('@/app/api/workspace/disputes/discrepancies/route');

      store.tables.set(bureauDiscrepancies, [plain]);
      const fromPlain = await (await GET(new NextRequest('http://localhost/api/workspace/disputes/discrepancies?clientId=client-1'))).json();

      store.tables.set(bureauDiscrepancies, [encrypted]);
      const fromEncrypted = await (await GET(new NextRequest('http://localhost/api/workspace/disputes/discrepancies?clientId=client-1'))).json();

      expect(fromEncrypted).toEqual(fromPlain);
      expect(fromEncrypted.discrepancies[0]).toMatchObject({
        creditorName: 'Capital Bank',
        accountNumber: '****4444',
        valueTransunion: '$500.00',
        valueExperian: '$900.00',
        valueEquifax: null,
        bureausAffected: ['transunion', 'experian'],
      });

      // POST resolve encrypts notes.
      store.tables.set(clients, [{ id: 'client-1' }]);
      const postRes = await POST(new NextRequest('http://localhost/api/workspace/disputes/discrepancies', {
        method: 'POST',
        body: JSON.stringify({ clientId: 'client-1', discrepancyId: 'disc-1', resolution: 'Confirmed balance with client' }),
      }));
      expect(postRes.status).toBe(200);
      expect(store.updates).toHaveLength(1);
      expect(String(store.updates[0].values.notes)).not.toContain('Confirmed balance');
      expect(decrypt(String(store.updates[0].values.notes))).toBe('Confirmed balance with client');

      // One damaged discrepancy row is isolated instead of taking down the whole discrepancy list.
      const truncated = String(encrypted.valueTransunion).slice(0, -1);
      store.tables.set(bureauDiscrepancies, [
        encrypted,
        { ...encrypted, id: 'disc-bad', valueTransunion: truncated },
      ]);
      const isolatedRes = await GET(new NextRequest('http://localhost/api/workspace/disputes/discrepancies?clientId=client-1'));
      expect(isolatedRes.status).toBe(200);
      const isolatedText = await isolatedRes.text();
      expect(isolatedText).not.toContain(truncated);
      const isolatedBody = JSON.parse(isolatedText);
      expect(isolatedBody.discrepancies).toHaveLength(2);
      const goodRow = isolatedBody.discrepancies.find((d: { id: string }) => d.id === 'disc-1');
      const badRow = isolatedBody.discrepancies.find((d: { id: string }) => d.id === 'disc-bad');
      expect(goodRow).toMatchObject({ id: 'disc-1', creditorName: 'Capital Bank', unreadable: false });
      expect(badRow).toMatchObject({
        id: 'disc-bad',
        creditorName: null,
        valueTransunion: null,
        isDisputable: false,
        suggestedReasonCode: null,
        unreadable: true,
      });
    });
  });

  // (f) inquiry_disputes.creditor_name
  describe('(f) inquiry_disputes.creditor_name', () => {
    it('encrypts creditorName on saveInquiries and reads plain and encrypted identically across workspace and portal', async () => {
      const inserted: Array<Record<string, unknown>> = [];
      const store = createTableDb();
      store.tables.set(creditAccounts, []);
      store.tables.set(negativeItems, []);
      store.tables.set(personalInfoDisputes, []);
      store.tables.set(inquiryDisputes, []);
      store.tables.set(disputes, []);
      store.db.insert = ((table: unknown) => ({
        values: async (vals: Record<string, unknown>) => {
          if (table === inquiryDisputes) {
            inserted.push(vals);
            store.tables.set(inquiryDisputes, [...(store.tables.get(inquiryDisputes) ?? []), vals]);
          }
        },
      })) as typeof store.db.insert;
      holder.db = store.db;

      const { beginReparse } = await import('@/lib/report-reparse');
      const reparse = await beginReparse(store.db as never, 'rep-1', 'client-1');
      await reparse.saveInquiries([{
        id: 'inq-1',
        clientId: 'client-1',
        creditReportId: 'rep-1',
        creditorName: 'Auto Finance Corp',
        bureau: 'equifax',
        inquiryDate: new Date('2026-08-01T00:00:00Z'),
        inquiryType: 'hard',
        isPastFcraLimit: false,
        daysSinceInquiry: 90,
        createdAt: new Date(),
      }]);

      expect(inserted).toHaveLength(1);
      expect(String(inserted[0].creditorName)).not.toContain('Auto Finance');
      expect(isCiphertextValue(inserted[0].creditorName)).toBe(true);
      expect(decrypt(String(inserted[0].creditorName))).toBe('Auto Finance Corp');

      const { loadClientCreditDataFor } = await import('@/lib/client-workspace/loaders');
      const fromEncrypted = await loadClientCreditDataFor('client-1');
      expect(fromEncrypted.inquiry_disputes[0].creditor_name).toBe('Auto Finance Corp');

      // Legacy plain row returns identical result.
      store.tables.set(inquiryDisputes, [{ ...inserted[0], creditorName: 'Auto Finance Corp' }]);
      const fromPlain = await loadClientCreditDataFor('client-1');
      expect(fromPlain.inquiry_disputes[0].creditor_name).toBe('Auto Finance Corp');

      // Portal high-risk-confirmations decrypts encrypted inquiry creditorName.
      store.tables.set(inquiryDisputes, [inserted[0]]);
      store.tables.set(evidencePackets, [{
        id: 'pkt-1',
        clientId: 'client-1',
        claimType: 'unauthorized_inquiry',
        disputeId: null,
        itemKind: 'inquiry',
        itemId: 'inq-1',
        confirmations: '[]',
        createdAt: new Date(),
      }]);
      const { GET } = await import('@/app/api/portal/high-risk-confirmations/route');
      const portalRes = await GET();
      expect(portalRes.status).toBe(200);
      const portalBody = await portalRes.json();
      expect(portalBody.packets[0].item.name).toBe('Auto Finance Corp');
    });
  });

  // (g) deletion_charges.match_signals
  describe('(g) deletion_charges.match_signals', () => {
    it('encrypts matchSignals on write, reads plain and encrypted identically, and marks an undecryptable value unavailable', async () => {
      const { encryptMatchSignals } = await import('@/lib/db-encryption');
      const { listCharges } = await import('@/lib/deletion-charge-store');

      const signalsJson = JSON.stringify({
        kind: 'gone',
        confidence: 95,
        accountNumberCompared: '4111222233339999',
        corrections: [{ field: 'creditor_name', original: 'Old', corrected: 'New', reason: 'Fix', at: '2026-12-01T00:00:00Z' }],
        proofReportRejected: true,
      });
      const encryptedSignals = encryptMatchSignals(signalsJson);
      expect(isCiphertextValue(encryptedSignals)).toBe(true);
      expect(decrypt(encryptedSignals)).toBe(signalsJson);
      expect(encryptMatchSignals(encryptedSignals)).toBe(encryptedSignals);

      const baseCharge = {
        id: 'chg-1',
        clientId: 'client-1',
        bureau: 'experian',
        creditorName: encrypt('Midland Funding'),
        accountNumberMasked: '****9999',
        itemType: 'collection',
        amountCents: 15000,
        status: 'needs_review',
        disputeRound: 1,
        proofKind: 'report_absence',
        matchConfidence: 95,
        baselineReportId: 'rep-1',
        proofReportId: 'rep-2',
        proofDocumentName: null,
        reinsertionFlaggedAt: null,
        reinsertionReportId: null,
        invoiceLineItemId: null,
        creditLineItemId: null,
        refundPaymentId: null,
        disputeId: 'disp-1',
        serviceEngagementId: 'eng-1',
      };

      const store = createTableDb();
      holder.db = store.db;

      store.tables.set(deletionCharges, [{ ...baseCharge, matchSignals: signalsJson }]);
      const fromPlain = await listCharges('client-1');

      store.tables.set(deletionCharges, [{ ...baseCharge, matchSignals: encryptedSignals }]);
      const fromEncrypted = await listCharges('client-1');

      expect(fromEncrypted).toEqual(fromPlain);
      expect(fromEncrypted[0].matchSignals).toMatchObject({ kind: 'gone', proofReportRejected: true });

      // In the list an undecryptable value is marked unavailable; verifying the charge is refused (deletion-charge-store.test.ts).
      store.tables.set(deletionCharges, [{ ...baseCharge, matchSignals: UNREADABLE_V3 }]);
      expect((await listCharges('client-1'))[0]).toMatchObject({ matchSignals: null, matchSignalsUnreadable: true });
    });
  });

  // (h) credit_accounts.remarks
  describe('(h) credit_accounts.remarks', () => {
    it('encrypts remarks on write (without altering/clearing) and reads plain and encrypted identically in loaders', async () => {
      const { encryptCreditAccountData, decryptCreditAccountData } = await import('@/lib/db-encryption');

      const originalRemarks = 'Account in dispute; placed for collection by First National Bank';
      const stored = encryptCreditAccountData({
        creditorName: 'Collector LLC',
        originalCreditor: 'First National Bank',
        remarks: originalRemarks,
      });
      expect(String(stored.remarks)).not.toContain('First National Bank');
      expect(isCiphertextValue(stored.remarks)).toBe(true);
      expect(encryptCreditAccountData(stored).remarks).toBe(stored.remarks);
      expect(decryptCreditAccountData(stored).remarks).toBe(originalRemarks);
      expect(decryptCreditAccountData({ remarks: originalRemarks }).remarks).toBe(originalRemarks);
      expect(encryptCreditAccountData({ remarks: null }).remarks).toBeNull();

      // Verify cross-bureau-loader decrypts remarks too (previously only decrypted creditorName & originalCreditor!).
      const store = createTableDb();
      holder.db = store.db;
      store.tables.set(creditReports, [{
        id: 'rep-1', clientId: 'client-1', bureau: 'combined', parseStatus: 'completed',
        reportDate: new Date('2026-12-01T00:00:00Z'), createdAt: new Date('2026-12-01T00:00:00Z'),
      }]);
      store.tables.set(creditAccounts, [{
        id: 'acc-1',
        clientId: 'client-1',
        creditReportId: 'rep-1',
        bureau: 'experian',
        tradelineKey: 'k1',
        creditorName: encrypt('Collector LLC'),
        originalCreditor: encrypt('First National Bank'),
        remarks: stored.remarks,
        accountNumber: '****1234',
      }]);
      store.tables.set(itemCorrections, []);

      const { loadComparableTradelines } = await import('@/lib/cross-bureau-loader');
      const tradelines = await loadComparableTradelines('client-1', 'rep-1');
      expect(tradelines[0].remarks).toBe(originalRemarks);
    });
  });
});
