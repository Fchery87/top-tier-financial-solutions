// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { ENCRYPTED_FIELDS } from '@/lib/db-encryption';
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

function corruptEnvelope(envelope: string): string {
  const at = envelope.length - 6;
  return envelope.slice(0, at) + (envelope[at] === '0' ? '1' : '0') + envelope.slice(at + 1);
}

class InMemoryRotationRepository implements EncryptionRotationRepository {
  readonly rows = new Map<EncryptionRotationTable, EncryptionRotationRow[]>();
  readonly runs = new Map<string, EncryptionRotationRun>();

  constructor(initial: Partial<Record<EncryptionRotationTable, EncryptionRotationRow[]>>) {
    for (const [table, list] of Object.entries(initial)) {
      if (list) {
        this.rows.set(
          table as EncryptionRotationTable,
          list.map((r) => ({ id: r.id, values: { ...r.values } })),
        );
      }
    }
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
    if (run) {
      this.runs.set(input.runId, { ...run, currentTable: input.nextTable, checkpointId: null, scannedCount: input.scannedCount, rotatedCount: input.rotatedCount });
    }
  }
  async failRun(input: { runId: string; failureClass: 'decryption_failed' | 'rotation_failed'; scannedCount: number; rotatedCount: number }) {
    const run = this.runs.get(input.runId);
    if (run) {
      this.runs.set(input.runId, { ...run, status: 'failed', failureClass: input.failureClass, scannedCount: input.scannedCount, rotatedCount: input.rotatedCount });
    }
  }
  async completeRun(input: { runId: string; scannedCount: number; rotatedCount: number }) {
    const run = this.runs.get(input.runId);
    if (run) {
      this.runs.set(input.runId, { ...run, status: 'completed', currentTable: null, checkpointId: null, scannedCount: input.scannedCount, rotatedCount: input.rotatedCount });
    }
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

describe('Issue #120 Part 2 encryption rotation coverage', () => {
  beforeEach(() => { setKeyring('k1', { k1: KEY_1 }); });

  it('registers all six Part 2 columns in ENCRYPTED_FIELDS and ROTATION_SOURCES', () => {
    expect(ENCRYPTED_FIELDS.creditAccounts).toContain('accountNumber');
    expect(ENCRYPTED_FIELDS.disputes).toContain('accountNumber');
    expect(ENCRYPTED_FIELDS.clientAgreements).toEqual(
      expect.arrayContaining(['cancellationReason', 'content', 'signatureData', 'feeTermsSnapshot']),
    );
    expect((ENCRYPTED_FIELDS as Record<string, readonly string[]>).letterApprovals).toContain('signatureText');

    expect(ENCRYPTION_ROTATION_TABLES).toContain('letter_approvals');
    expect(ROTATION_SOURCES.credit_accounts.columns).toHaveProperty('accountNumber');
    expect(ROTATION_SOURCES.disputes.columns).toHaveProperty('accountNumber');
    expect(ROTATION_SOURCES.client_agreements.columns).toHaveProperty('content');
    expect(ROTATION_SOURCES.client_agreements.columns).toHaveProperty('signatureData');
    expect(ROTATION_SOURCES.client_agreements.columns).toHaveProperty('feeTermsSnapshot');
    expect(ROTATION_SOURCES['letter_approvals' as EncryptionRotationTable].columns).toHaveProperty('signatureText');
  });

  const part2Cases: Array<[string, Record<string, string | null>]> = [
    ['credit_accounts', { creditorName: 'Capital One', originalCreditor: null, remarks: 'Disputed by consumer', accountNumber: '****4321' }],
    ['disputes', { creditorName: 'Capital One', accountNumber: '****4321' }],
    ['client_agreements', {
      cancellationReason: null,
      content: '<p>Agreement — café 日本語</p>\r\n<img src="data:image/png;base64,iVBORw0KGgo=" />  ',
      signatureData: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
      feeTermsSnapshot: 'Pay-per-deletion fees, charged only after each deletion is verified:\r\n- Collection: $150.00  ',
    }],
    ['letter_approvals', { signatureText: 'Jane Q. Client' }],
  ];

  for (const [table, plainValues] of part2Cases) {
    it(`rotates ${table} from plain -> k1 -> k2 byte-for-byte and reports rotated=0 on a second dry run`, async () => {
      const repo = new InMemoryRotationRepository({ [table as EncryptionRotationTable]: [{ id: 'row-1', values: plainValues }] });

      const dry1 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: false });
      expect(dry1).toMatchObject({ status: 'completed', scannedCount: 1, rotatedCount: 1, failureClass: null });
      expect(repo.rows.get(table as EncryptionRotationTable)![0].values).toEqual(plainValues);

      const exec1 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-p2-1' });
      expect(exec1).toMatchObject({ status: 'completed', scannedCount: 1, rotatedCount: 1, failureClass: null });

      const afterK1 = repo.rows.get(table as EncryptionRotationTable)![0].values;
      for (const [field, original] of Object.entries(plainValues)) {
        if (original === null) {
          expect(afterK1[field]).toBeNull();
          continue;
        }
        expect(afterK1[field]?.startsWith('v3:k1:')).toBe(true);
        expect(decrypt(afterK1[field]!)).toBe(original);
      }

      const dry2 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: false });
      expect(dry2).toMatchObject({ status: 'completed', scannedCount: 1, rotatedCount: 0, failureClass: null });

      setKeyring('k2', { k1: KEY_1, k2: KEY_2 });
      const exec2 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-p2-2' });
      expect(exec2).toMatchObject({ status: 'completed', scannedCount: 1, rotatedCount: 1, failureClass: null });
      const afterK2 = repo.rows.get(table as EncryptionRotationTable)![0].values;
      for (const [field, original] of Object.entries(plainValues)) {
        if (original === null) continue;
        expect(afterK2[field]?.startsWith('v3:k2:')).toBe(true);
        expect(decrypt(afterK2[field]!)).toBe(original);
      }

      const dry3 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: false });
      expect(dry3).toMatchObject({ status: 'completed', scannedCount: 1, rotatedCount: 0, failureClass: null });
    });
  }

  it('keeps empty client_agreements.content and feeTermsSnapshot as empty strings without rotating them', async () => {
    const repo = new InMemoryRotationRepository({
      client_agreements: [{ id: 'ag-empty', values: { cancellationReason: null, content: '', signatureData: null, feeTermsSnapshot: '' } }],
    });
    const exec = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-empty' });
    expect(exec).toMatchObject({ status: 'completed', scannedCount: 1, rotatedCount: 0, failureClass: null });
    expect(repo.rows.get('client_agreements')![0].values).toEqual({ cancellationReason: null, content: '', signatureData: null, feeTermsSnapshot: '' });
  });

  it('fails closed on corrupted active-key ciphertext in Part 2 columns during dry run', async () => {
    const bad = corruptEnvelope(encrypt('****4321')!);
    const repo = new InMemoryRotationRepository({
      credit_accounts: [{ id: 'acc-bad', values: { creditorName: encrypt('Acme')!, originalCreditor: null, remarks: null, accountNumber: bad } }],
    });
    const dry = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: false });
    expect(dry).toMatchObject({ status: 'failed', failureClass: 'decryption_failed' });
  });

  it('uses compare-and-set and never writes updated_at when rotating Part 2 tables', async () => {
    const dialect = new PgDialect();
    for (const [table, field, plain] of [
      ['credit_accounts', 'accountNumber', '****1234'],
      ['disputes', 'accountNumber', '****1234'],
      ['client_agreements', 'content', '<p>Signed</p>'],
      ['letter_approvals', 'signatureText', 'Jane Doe'],
    ] as const) {
      let capturedSet: Record<string, unknown> | null = null;
      let capturedWhereSql = '';
      const tx = {
        update: () => ({
          set: (values: Record<string, unknown>) => {
            capturedSet = values;
            return {
              where: (condition: Parameters<PgDialect['sqlToQuery']>[0]) => {
                capturedWhereSql = dialect.sqlToQuery(condition).sql;
                return { returning: async () => [{ id: 'row-1' }] };
              },
            };
          },
        }),
      };

      const ok = await updateRotationRow(tx as never, {
        table: table as EncryptionRotationTable,
        rowId: 'row-1',
        values: { [field]: encrypt(plain)! },
        expected: { [field]: plain },
      });

      expect(ok).toBe(true);
      expect(capturedSet).not.toBeNull();
      expect(Object.keys(capturedSet!)).toEqual([field]);
      expect(capturedSet!).not.toHaveProperty('updatedAt');
      expect(capturedSet!).not.toHaveProperty('updated_at');
      expect(capturedWhereSql).toContain('=');
    }
  });
});
