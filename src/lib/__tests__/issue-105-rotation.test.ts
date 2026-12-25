// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  classifyCiphertextValue,
  computeFindingTextHash,
  decrypt,
  encrypt,
  getActiveEncryptionKeyId,
  isCiphertextValue,
} from '@/lib/encryption';
import {
  ENCRYPTION_ROTATION_TABLES,
  runEncryptionRotation,
  type EncryptionRotationCommit,
  type EncryptionRotationCryptography,
  type EncryptionRotationRepository,
  type EncryptionRotationRow,
  type EncryptionRotationRun,
  type EncryptionRotationTable,
} from '@/lib/encryption-rotation';
import { ROTATION_SOURCES, updateRotationRow } from '@/lib/encryption-rotation-store';

const KEY_1 = '11'.repeat(32);
const KEY_2 = '22'.repeat(32);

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

function realCrypto(): EncryptionRotationCryptography {
  return {
    activeKeyId: getActiveEncryptionKeyId(),
    encrypt: (value) => {
      const ciphertext = encrypt(value);
      if (!ciphertext) throw new Error('Empty value');
      return ciphertext;
    },
    decrypt: (value) => decrypt(value) ?? '',
    isCiphertext: isCiphertextValue,
    classifyValue: classifyCiphertextValue,
    hashFindingText: computeFindingTextHash,
  };
}

class MemoryRotationRepository implements EncryptionRotationRepository {
  readonly rows = new Map<EncryptionRotationTable, EncryptionRotationRow[]>();
  readonly runs = new Map<string, EncryptionRotationRun>();

  constructor(table: EncryptionRotationTable, initialRows: EncryptionRotationRow[]) {
    this.rows.set(table, initialRows.map((r) => ({ id: r.id, values: { ...r.values } })));
  }

  async findRun(runId: string) { return this.runs.get(runId) ?? null; }
  async createRun(run: EncryptionRotationRun) { this.runs.set(run.id, { ...run }); }
  async fetchRows(input: { table: EncryptionRotationTable; afterId: string | null; limit: number }) {
    const list = this.rows.get(input.table) ?? [];
    return list
      .filter((row) => input.afterId === null || row.id > input.afterId)
      .slice(0, input.limit)
      .map((row) => ({ id: row.id, values: { ...row.values } }));
  }
  async fetchRow(input: { table: EncryptionRotationTable; rowId: string }) {
    const row = (this.rows.get(input.table) ?? []).find((r) => r.id === input.rowId);
    return row ? { id: row.id, values: { ...row.values } } : null;
  }
  async commitRow(input: EncryptionRotationCommit): Promise<'committed' | 'conflict'> {
    const list = this.rows.get(input.table) ?? [];
    const row = list.find((r) => r.id === input.rowId);
    const fields = Object.keys(input.values);
    if (fields.length > 0) {
      if (!row || fields.some((field) => row.values[field] !== input.expected[field])) return 'conflict';
      row.values = { ...row.values, ...input.values };
    }
    const run = this.runs.get(input.runId);
    if (run) {
      this.runs.set(input.runId, {
        ...run,
        currentTable: input.table,
        checkpointId: input.rowId,
        scannedCount: input.scannedCount,
        rotatedCount: input.rotatedCount,
      });
    }
    return 'committed';
  }
  async advanceTable(input: { runId: string; nextTable: EncryptionRotationTable | null; scannedCount: number; rotatedCount: number }) {
    const run = this.runs.get(input.runId);
    if (run) this.runs.set(input.runId, { ...run, currentTable: input.nextTable, checkpointId: null, scannedCount: input.scannedCount, rotatedCount: input.rotatedCount });
  }
  async failRun(input: { runId: string; failureClass: 'decryption_failed' | 'rotation_failed'; scannedCount: number; rotatedCount: number }) {
    const run = this.runs.get(input.runId);
    if (run) this.runs.set(input.runId, { ...run, status: 'failed', failureClass: input.failureClass, scannedCount: input.scannedCount, rotatedCount: input.rotatedCount });
  }
  async completeRun(input: { runId: string; scannedCount: number; rotatedCount: number }) {
    const run = this.runs.get(input.runId);
    if (run) this.runs.set(input.runId, { ...run, status: 'completed', currentTable: null, checkpointId: null, scannedCount: input.scannedCount, rotatedCount: input.rotatedCount });
  }
}

beforeAll(() => { setKeyring('k1', { k1: KEY_1 }); });
afterAll(() => {
  if (originalEnv.keyring === undefined) delete process.env.ENCRYPTION_KEYRING;
  else process.env.ENCRYPTION_KEYRING = originalEnv.keyring;
  if (originalEnv.activeKeyId === undefined) delete process.env.ENCRYPTION_ACTIVE_KEY_ID;
  else process.env.ENCRYPTION_ACTIVE_KEY_ID = originalEnv.activeKeyId;
  if (originalEnv.legacyKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = originalEnv.legacyKey;
});

describe('Issue #105 encryption rotation coverage', () => {
  beforeEach(() => { setKeyring('k1', { k1: KEY_1 }); });

  it('registers all new tables and columns in ENCRYPTION_ROTATION_TABLES and ROTATION_SOURCES', () => {
    expect(ENCRYPTION_ROTATION_TABLES).toEqual(expect.arrayContaining([
      'item_corrections',
      'dispute_letter_revisions',
      'finding_reviews',
      'bureau_discrepancies',
      'inquiry_disputes',
      'disputes',
      'deletion_charges',
      'credit_accounts',
    ]));
    expect(Object.keys(ROTATION_SOURCES.item_corrections.columns)).toEqual(expect.arrayContaining(['originalValue', 'correctedValue']));
    expect(Object.keys(ROTATION_SOURCES.disputes.columns)).toEqual(expect.arrayContaining(['letterContent', 'letterContextSnapshot', 'citedFindings']));
    expect(Object.keys(ROTATION_SOURCES.dispute_letter_revisions.columns)).toEqual(expect.arrayContaining(['content']));
    expect(Object.keys(ROTATION_SOURCES.finding_reviews.columns)).toEqual(expect.arrayContaining(['findingText', 'findingTextHash']));
    expect(Object.keys(ROTATION_SOURCES.bureau_discrepancies.columns)).toEqual(expect.arrayContaining([
      'creditorName', 'accountNumber', 'valueTransunion', 'valueExperian', 'valueEquifax', 'disputeRecommendation', 'notes',
    ]));
    expect(Object.keys(ROTATION_SOURCES.inquiry_disputes.columns)).toEqual(expect.arrayContaining(['creditorName']));
    expect(Object.keys(ROTATION_SOURCES.deletion_charges.columns)).toEqual(expect.arrayContaining(['creditorName', 'matchSignals']));
    expect(Object.keys(ROTATION_SOURCES.credit_accounts.columns)).toEqual(expect.arrayContaining(['creditorName', 'originalCreditor', 'remarks']));
  });

  const cases: Array<[EncryptionRotationTable, Record<string, string | null>]> = [
    ['item_corrections', { originalValue: 'Old Bank', correctedValue: 'New Bank' }],
    ['disputes', { letterContent: 'Dear Equifax,\r\nPlease verify.', citedFindings: '["Finding 1"]' }],
    ['dispute_letter_revisions', { content: 'Revision 1 body\r\nExact line endings.' }],
    ['bureau_discrepancies', {
      creditorName: 'Capital Bank',
      accountNumber: '****4444',
      valueTransunion: '$500',
      valueExperian: '$900',
      valueEquifax: null,
      disputeRecommendation: 'Dispute mismatch',
      notes: 'Resolved',
    }],
    ['inquiry_disputes', { creditorName: 'Auto Lender Inc' }],
    ['deletion_charges', { creditorName: 'Midland', matchSignals: '{"kind":"gone","accountNumberCompared":"4111222233334444"}' }],
    ['credit_accounts', { creditorName: 'Collector', originalCreditor: 'Origin Bank', remarks: 'Original creditor: Origin Bank' }],
  ];

  it.each(cases)('rotates %s: plain -> k1 -> k2 and is a no-op on rerun', async (table, plainValues) => {
    const repo = new MemoryRotationRepository(table, [{ id: 'row-1', values: plainValues }]);

    // Run 1: plain -> k1
    const r1 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-1' });
    expect(r1).toMatchObject({ status: 'completed', rotatedCount: 1 });
    const afterR1 = repo.rows.get(table)![0].values;
    for (const [col, plain] of Object.entries(plainValues)) {
      if (plain === null) {
        expect(afterR1[col]).toBeNull();
      } else {
        expect(afterR1[col]).toMatch(/^v3:k1:/);
        expect(decrypt(afterR1[col])).toBe(plain);
      }
    }

    // Run 2 on same key: idempotent no-op
    const r2 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-2' });
    expect(r2).toMatchObject({ status: 'completed', rotatedCount: 0 });
    expect(repo.rows.get(table)![0].values).toEqual(afterR1);

    // Run 3: k1 -> k2
    setKeyring('k2', { k1: KEY_1, k2: KEY_2 });
    const r3 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-3' });
    expect(r3).toMatchObject({ status: 'completed', rotatedCount: 1 });
    const afterR3 = repo.rows.get(table)![0].values;
    for (const [col, plain] of Object.entries(plainValues)) {
      if (plain === null) {
        expect(afterR3[col]).toBeNull();
      } else {
        expect(afterR3[col]).toMatch(/^v3:k2:/);
        expect(decrypt(afterR3[col])).toBe(plain);
      }
    }

    // Run 4 on k2: idempotent no-op
    const r4 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-4' });
    expect(r4).toMatchObject({ status: 'completed', rotatedCount: 0 });
  });

  it('rotates inner sensitive fields of disputes.letter_context_snapshot while keeping id and structure plain', async () => {
    const plainSnapshot = JSON.stringify({
      version: 1,
      reasonCodes: ['inaccurate_reporting'],
      identityTheftFlag: false,
      items: [{
        id: 'item-42',
        kind: 'tradeline',
        bureau: 'experian',
        creditorName: 'Acme Credit',
        originalCreditor: 'Origin Bank',
        accountNumber: '****4321',
        itemType: 'collection',
        amount: 950,
        dateReported: '2026-10-01',
        remarks: 'Sold to Acme',
        bureauTemplate: 'first_dispute',
      }],
    });
    const repo = new MemoryRotationRepository('disputes', [{ id: 'd-1', values: { letterContextSnapshot: plainSnapshot } }]);

    // Plain -> k1
    const r1 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-s1' });
    expect(r1).toMatchObject({ status: 'completed', rotatedCount: 1 });
    const snap1 = repo.rows.get('disputes')![0].values.letterContextSnapshot!;
    expect(snap1).toContain('"id":"item-42"');
    const parsed1 = JSON.parse(snap1);
    for (const field of ['creditorName', 'originalCreditor', 'accountNumber', 'amount', 'dateReported', 'remarks']) {
      expect(parsed1.items[0][field]).toMatch(/^v3:k1:/);
      expect(isCiphertextValue(parsed1.items[0][field])).toBe(true);
    }
    expect(decrypt(parsed1.items[0].creditorName)).toBe('Acme Credit');
    expect(decrypt(parsed1.items[0].originalCreditor)).toBe('Origin Bank');
    expect(decrypt(parsed1.items[0].accountNumber)).toBe('****4321');
    expect(decrypt(parsed1.items[0].amount)).toBe('950');
    expect(decrypt(parsed1.items[0].dateReported)).toBe('2026-10-01');
    expect(decrypt(parsed1.items[0].remarks)).toBe('Sold to Acme');

    // Rerun on k1: no-op
    const r2 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-s2' });
    expect(r2).toMatchObject({ status: 'completed', rotatedCount: 0 });
    expect(repo.rows.get('disputes')![0].values.letterContextSnapshot).toBe(snap1);

    // k1 -> k2
    setKeyring('k2', { k1: KEY_1, k2: KEY_2 });
    const r3 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-s3' });
    expect(r3).toMatchObject({ status: 'completed', rotatedCount: 1 });
    const parsed3 = JSON.parse(repo.rows.get('disputes')![0].values.letterContextSnapshot!);
    expect(parsed3.items[0].creditorName).toMatch(/^v3:k2:/);
    expect(decrypt(parsed3.items[0].creditorName)).toBe('Acme Credit');

    // Rerun on k2: no-op
    const r4 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-s4' });
    expect(r4).toMatchObject({ status: 'completed', rotatedCount: 0 });
  });

  it('rotates finding_reviews: fills null findingTextHash, recomputes hash on key rotation, and uses IS NULL in CAS', async () => {
    const text = 'Scheduled monthly payment on charged-off tradeline.';
    const repo = new MemoryRotationRepository('finding_reviews', [{
      id: 'fr-1',
      values: { findingText: text, findingTextHash: null },
    }]);

    // Plain + null hash -> k1 ciphertext + h1:k1 hash
    const r1 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-f1' });
    expect(r1).toMatchObject({ status: 'completed', rotatedCount: 1 });
    const row1 = repo.rows.get('finding_reviews')![0].values;
    expect(row1.findingText).toMatch(/^v3:k1:/);
    expect(decrypt(row1.findingText)).toBe(text);
    expect(row1.findingTextHash).toBe(computeFindingTextHash(text));

    // Rerun on k1: no-op
    const r2 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-f2' });
    expect(r2).toMatchObject({ status: 'completed', rotatedCount: 0 });

    // k1 -> k2: re-encrypts text AND recomputes hash under k2
    setKeyring('k2', { k1: KEY_1, k2: KEY_2 });
    const r3 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-f3' });
    expect(r3).toMatchObject({ status: 'completed', rotatedCount: 1 });
    const row3 = repo.rows.get('finding_reviews')![0].values;
    expect(row3.findingText).toMatch(/^v3:k2:/);
    expect(decrypt(row3.findingText)).toBe(text);
    expect(row3.findingTextHash).toBe(computeFindingTextHash(text));
    expect(row3.findingTextHash).toMatch(/^h1:k2:/);

    // Rerun on k2: no-op
    const r4 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-f4' });
    expect(r4).toMatchObject({ status: 'completed', rotatedCount: 0 });

    // Verify updateRotationRow generates IS NULL when expected value is null.
    let condition: Parameters<PgDialect['sqlToQuery']>[0] | undefined;
    const tx = { update: () => ({ set: () => ({ where: (where: typeof condition) => { condition = where; return { returning: async () => [{ id: 'fr-1' }] }; } }) }) };
    expect(await updateRotationRow(tx as never, {
      table: 'finding_reviews',
      rowId: 'fr-1',
      values: { findingText: 'enc', findingTextHash: 'h1:k1:abc' },
      expected: { findingText: text, findingTextHash: null },
    })).toBe(true);
    const query = new PgDialect().sqlToQuery(condition!);
    expect(query.sql).toContain('"finding_reviews"."finding_text_hash" is null');
  });

  it('encrypts a plain letter that merely starts with v2: or v3: instead of misreading it as ciphertext', async () => {
    const tricky = 'v3: see note';
    const repo = new MemoryRotationRepository('disputes', [{ id: 'd-tricky', values: { letterContent: tricky } }]);

    const res = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-tricky' });
    expect(res).toMatchObject({ status: 'completed', rotatedCount: 1 });
    const stored = repo.rows.get('disputes')![0].values.letterContent!;
    expect(isCiphertextValue(stored)).toBe(true);
    expect(decrypt(stored)).toBe(tricky);
  });

  it('stops with decryption_failed on a truncated v3 envelope in dry run and execute without re-encrypting it', async () => {
    const truncated = encrypt('Dear Equifax, please verify.')!.slice(0, -1);
    const repo = new MemoryRotationRepository('disputes', [{ id: 'd-trunc', values: { letterContent: truncated } }]);

    const dry = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: false });
    expect(dry).toMatchObject({ status: 'failed', failureClass: 'decryption_failed' });
    expect(repo.rows.get('disputes')![0].values.letterContent).toBe(truncated);

    const exec = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-trunc' });
    expect(exec).toMatchObject({ status: 'failed', failureClass: 'decryption_failed' });
    expect(repo.rows.get('disputes')![0].values.letterContent).toBe(truncated);

    // Also catches a truncated-IV v3 envelope (not matching exact 24-hex IV prefix) without re-encrypting it.
    const truncatedIv = `v3:k1:${'a'.repeat(23)}:${'b'.repeat(32)}:${'c'.repeat(16)}`;
    const ivRepo = new MemoryRotationRepository('disputes', [{ id: 'd-trunc-iv', values: { letterContent: truncatedIv } }]);
    const ivDry = await runEncryptionRotation({ repository: ivRepo, cryptography: realCrypto(), execute: false });
    expect(ivDry).toMatchObject({ status: 'failed', failureClass: 'decryption_failed' });
    expect(ivRepo.rows.get('disputes')![0].values.letterContent).toBe(truncatedIv);
  });

  it('stops on an envelope with stray whitespace and on a snapshot that is not valid JSON', async () => {
    const envelope = encrypt('Dear Equifax, please verify.')!;
    const cases: Array<Record<string, string>> = [
      { letterContent: `${envelope}\n` },
      { letterContent: `${envelope.slice(0, 50)} ${envelope.slice(50)}` },
      { letterContextSnapshot: '{"items":[{"creditorName":"Example Bank"' },
    ];
    for (const values of cases) {
      const repo = new MemoryRotationRepository('disputes', [{ id: 'd-bad', values: { ...values } }]);
      const res = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-bad' });
      expect(res.status).toBe('failed');
      expect(repo.rows.get('disputes')![0].values).toEqual(values);
    }
  });

  it('gives legacy findings that differ only in spacing or Unicode form their own hashes, as the old text index did', () => {
    const texts = ['Caf\u00e9 balance', 'Cafe\u0301 balance', 'Caf\u00e9 balance '];
    expect(new Set(texts.map(computeFindingTextHash)).size).toBe(3);
  });

  it('authenticates values already under the active key in both dry run and execute and fails on tampered auth tags', async () => {
    const valid = encrypt('Dear Experian, please verify.')!;
    const tampered = `${valid.slice(0, -1)}${valid.endsWith('0') ? '1' : '0'}`;
    expect(tampered).toMatch(/^v3:k1:/);
    expect(isCiphertextValue(tampered)).toBe(true);

    const repo = new MemoryRotationRepository('disputes', [{ id: 'd-tampered', values: { letterContent: tampered } }]);
    const dry = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: false });
    expect(dry).toMatchObject({ status: 'failed', failureClass: 'decryption_failed' });

    const exec = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-tampered' });
    expect(exec).toMatchObject({ status: 'failed', failureClass: 'decryption_failed' });
    expect(repo.rows.get('disputes')![0].values.letterContent).toBe(tampered);

    // Also verifies active-key values nested inside letter_context_snapshot.
    const snapWithTampered = JSON.stringify({
      version: 1,
      items: [{ id: 'item-1', kind: 'tradeline', creditorName: tampered }],
    });
    const snapRepo = new MemoryRotationRepository('disputes', [{ id: 'd-snap-bad', values: { letterContextSnapshot: snapWithTampered } }]);
    const snapDry = await runEncryptionRotation({ repository: snapRepo, cryptography: realCrypto(), execute: false });
    expect(snapDry).toMatchObject({ status: 'failed', failureClass: 'decryption_failed' });

    // Also verifies active-key finding_reviews rows.
    const findingRepo = new MemoryRotationRepository('finding_reviews', [{
      id: 'fr-bad',
      values: { findingText: tampered, findingTextHash: computeFindingTextHash('anything') },
    }]);
    const findingDry = await runEncryptionRotation({ repository: findingRepo, cryptography: realCrypto(), execute: false });
    expect(findingDry).toMatchObject({ status: 'failed', failureClass: 'decryption_failed' });
  });
});
