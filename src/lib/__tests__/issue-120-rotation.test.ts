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

function camelToSnake(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

class MultiTableRotationRepository implements EncryptionRotationRepository {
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
      this.runs.set(input.runId, {
        ...run,
        currentTable: input.nextTable,
        checkpointId: null,
        scannedCount: input.scannedCount,
        rotatedCount: input.rotatedCount,
      });
    }
  }
  async failRun(input: { runId: string; failureClass: 'decryption_failed' | 'rotation_failed'; scannedCount: number; rotatedCount: number }) {
    const run = this.runs.get(input.runId);
    if (run) {
      this.runs.set(input.runId, {
        ...run,
        status: 'failed',
        failureClass: input.failureClass,
        scannedCount: input.scannedCount,
        rotatedCount: input.rotatedCount,
      });
    }
  }
  async completeRun(input: { runId: string; scannedCount: number; rotatedCount: number }) {
    const run = this.runs.get(input.runId);
    if (run) {
      this.runs.set(input.runId, {
        ...run,
        status: 'completed',
        currentTable: null,
        checkpointId: null,
        scannedCount: input.scannedCount,
        rotatedCount: input.rotatedCount,
      });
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

describe('Issue #120 Part 1 encryption rotation coverage', () => {
  beforeEach(() => { setKeyring('k1', { k1: KEY_1 }); });

  it('covers every field in ENCRYPTED_FIELDS inside ROTATION_SOURCES (with explicit exceptions if any)', () => {
    // Intended exceptions: none for ENCRYPTED_FIELDS; every encrypted column must be rotated.
    const INTENDED_EXCEPTIONS = new Set<string>([]);
    const missing: string[] = [];

    for (const [camelTable, fields] of Object.entries(ENCRYPTED_FIELDS)) {
      const snakeTable = camelToSnake(camelTable) as EncryptionRotationTable;
      const source = ROTATION_SOURCES[snakeTable];
      if (!source) {
        missing.push(`${snakeTable}.* (table missing from ROTATION_SOURCES)`);
        continue;
      }
      expect(ENCRYPTION_ROTATION_TABLES).toContain(snakeTable);
      for (const field of fields) {
        const key = `${snakeTable}.${field}`;
        if (INTENDED_EXCEPTIONS.has(key)) continue;
        if (!(field in source.columns)) {
          missing.push(key);
        }
      }
    }

    expect(missing).toEqual([]);
  });

  const part1Cases: Array<[EncryptionRotationTable, Record<string, string | null>]> = [
    ['clients', { notes: 'Client prefers evening calls.' }],
    ['consumer_profiles', { middleName: 'Marie', addressCity: 'Albany', addressState: 'NY', addressZip: '12207' }],
    ['negative_items', { notes: '{"matchConfidence":0.95}', manualReason: 'Missed by parser', dispositionReason: 'Verified accurate by client' }],
    ['disputes', { responseNotes: 'Bureau asked for extra ID', escalationReason: 'No response within 30 days' }],
    ['dispute_outcomes', { notes: 'Deleted after round 1 verification.' }],
    ['dispute_letter_revisions', { content: 'Dear Equifax, please investigate.', lintFindings: '[{"code":"warn"}]', promptUsed: null }],
    ['item_corrections', { originalValue: 'Old Bank', correctedValue: 'New Bank', reason: 'OCR misread' }],
    ['deletion_charges', { creditorName: 'Acme Collections', rejectionReason: 'Wrong account', reversalReason: 'Reappeared on pull' }],
    ['fcra_compliance_items', { creditorName: 'Midland Funding' }],
    ['invoice_line_items', { description: 'Collection deleted — Acme (Experian)' }],
    ['client_notes', { content: 'Spoke with client about proof of address.' }],
    ['messages', { content: 'Please upload a clearer utility bill.' }],
    ['client_feedback', { comment: 'Very responsive team!' }],
    ['client_identity_documents', { notes: 'Clear front and back', rejectionReason: 'Glare over expiration date' }],
    ['client_secondary_bureau_freezes', { notes: 'Requested online via LexisNexis portal' }],
    ['invoice_payments', { notes: 'Check #1042 received by mail' }],
    ['client_agreements', { cancellationReason: 'Client cancelled within 3 business days' }],
    ['invoices', { description: 'Credit audit fee for Q4 review', refundReason: 'Cancelled within CROA window' }],
  ];

  for (const [table, plainValues] of part1Cases) {
    it(`rotates ${table} from plain -> k1 -> k2 and reports rotated=0 on a second dry run`, async () => {
      const repo = new MultiTableRotationRepository({ [table]: [{ id: 'row-1', values: plainValues }] });

      const dry1 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: false });
      expect(dry1).toMatchObject({ status: 'completed', scannedCount: 1, rotatedCount: 1, failureClass: null });
      // Dry run does not mutate stored values
      expect(repo.rows.get(table)![0].values).toEqual(plainValues);

      const exec1 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-1' });
      expect(exec1).toMatchObject({ status: 'completed', scannedCount: 1, rotatedCount: 1, failureClass: null });

      const afterK1 = repo.rows.get(table)![0].values;
      for (const [field, original] of Object.entries(plainValues)) {
        if (original === null) {
          expect(afterK1[field]).toBeNull();
          continue;
        }
        expect(afterK1[field]).not.toBe(original);
        expect(afterK1[field]?.startsWith('v3:k1:')).toBe(true);
        expect(decrypt(afterK1[field]!)).toBe(original);
      }

      const dry2 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: false });
      expect(dry2).toMatchObject({ status: 'completed', scannedCount: 1, rotatedCount: 0, failureClass: null });

      // Key rotation k1 -> k2
      setKeyring('k2', { k1: KEY_1, k2: KEY_2 });
      const exec2 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-2' });
      expect(exec2).toMatchObject({ status: 'completed', scannedCount: 1, rotatedCount: 1, failureClass: null });
      const afterK2 = repo.rows.get(table)![0].values;
      for (const [field, original] of Object.entries(plainValues)) {
        if (original === null) continue;
        expect(afterK2[field]?.startsWith('v3:k2:')).toBe(true);
        expect(decrypt(afterK2[field]!)).toBe(original);
      }

      const dry3 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: false });
      expect(dry3).toMatchObject({ status: 'completed', scannedCount: 1, rotatedCount: 0, failureClass: null });
    });
  }

  it('clears dispute_letter_revisions.prompt_used in execute mode, counts it in dry run, and reports rotated=0 after clearing', async () => {
    const encryptedContent = encrypt('Letter body')!;
    const encryptedLint = encrypt('[]')!;
    const repo = new MultiTableRotationRepository({
      dispute_letter_revisions: [
        { id: 'rev-1', values: { content: encryptedContent, lintFindings: encryptedLint, promptUsed: 'Rewrite prompt with sensitive text' } },
        { id: 'rev-2', values: { content: encryptedContent, lintFindings: encryptedLint, promptUsed: '' } },
        { id: 'rev-3', values: { content: encryptedContent, lintFindings: encryptedLint, promptUsed: null } },
      ],
    });

    const dry1 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: false });
    expect(dry1).toMatchObject({ status: 'completed', scannedCount: 3, rotatedCount: 2, failureClass: null });
    // Dry run must not write
    expect(repo.rows.get('dispute_letter_revisions')![0].values.promptUsed).toBe('Rewrite prompt with sensitive text');
    expect(repo.rows.get('dispute_letter_revisions')![1].values.promptUsed).toBe('');

    const exec = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-clear-prompts' });
    expect(exec).toMatchObject({ status: 'completed', scannedCount: 3, rotatedCount: 2, failureClass: null });
    expect(repo.rows.get('dispute_letter_revisions')!.map((r) => r.values.promptUsed)).toEqual([null, null, null]);

    // Safe to rerun; second dry run reports rotated=0
    const dry2 = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: false });
    expect(dry2).toMatchObject({ status: 'completed', scannedCount: 3, rotatedCount: 0, failureClass: null });

    const rerun = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: true, runId: 'run-clear-prompts-2' });
    expect(rerun).toMatchObject({ status: 'completed', scannedCount: 3, rotatedCount: 0, failureClass: null });
  });

  it('updateRotationRow emits NULL assignment and CAS predicate when clearing promptUsed', async () => {
    const dialect = new PgDialect();
    let capturedSet: Record<string, unknown> | undefined;
    let capturedSql = '';
    let capturedParams: unknown[] = [];
    const tx = {
      update: () => ({
        set: (values: Record<string, unknown>) => {
          capturedSet = values;
          return {
            where: (condition: unknown) => {
              const built = dialect.sqlToQuery(condition as never);
              capturedSql = built.sql;
              capturedParams = built.params;
              return { returning: async () => [{ id: 'rev-1' }] };
            },
          };
        },
      }),
    };

    const ok = await updateRotationRow(tx as never, {
      table: 'dispute_letter_revisions',
      rowId: 'rev-1',
      values: { promptUsed: null },
      expected: { promptUsed: 'Old prompt' },
    });
    expect(ok).toBe(true);
    expect(capturedSet).toEqual({ promptUsed: null });
    expect(capturedSql).toContain('"prompt_used" = $2');
    expect(capturedParams).toContain('Old prompt');
  });

  it('resumes cleanly from a stored checkpoint at an earlier table and reaches newly added Part 1 tables', async () => {
    const repo = new MultiTableRotationRepository({
      clients: [
        { id: 'c-1', values: { notes: encrypt('Already done') } },
        { id: 'c-2', values: { notes: 'Still plain client note' } },
      ],
      audit_reports: [
        { id: 'ar-1', values: { reportHtml: '<html>Plain audit</html>' } },
      ],
      client_notes: [
        { id: 'cn-1', values: { content: 'Plain note in new table' } },
      ],
      client_agreements: [
        { id: 'ca-1', values: { cancellationReason: 'Cancelled in window' } },
      ],
    });
    // Simulate a prior run paused mid-table on `clients` after c-1
    repo.runs.set('run-resume', {
      id: 'run-resume',
      activeKeyId: 'k1',
      status: 'failed',
      currentTable: 'clients',
      checkpointId: 'c-1',
      scannedCount: 1,
      rotatedCount: 1,
      failureClass: 'rotation_failed',
    });

    const resumed = await runEncryptionRotation({
      repository: repo,
      cryptography: realCrypto(),
      execute: true,
      resumeRunId: 'run-resume',
    });
    expect(resumed).toMatchObject({ status: 'completed', scannedCount: 7, rotatedCount: 5, failureClass: null });
    expect(isCiphertextValue(repo.rows.get('clients')![1].values.notes)).toBe(true);
    expect(isCiphertextValue(repo.rows.get('audit_reports')![0].values.reportHtml)).toBe(true);
    expect(isCiphertextValue(repo.rows.get('client_notes')![0].values.content)).toBe(true);
    expect(isCiphertextValue(repo.rows.get('client_agreements')![0].values.cancellationReason)).toBe(true);
  });

  it('places invoices last in ENCRYPTION_ROTATION_TABLES and ROTATION_SOURCES', () => {
    expect(ENCRYPTION_ROTATION_TABLES[ENCRYPTION_ROTATION_TABLES.length - 1]).toBe('invoices');
    const sourceKeys = Object.keys(ROTATION_SOURCES);
    expect(sourceKeys[sourceKeys.length - 1]).toBe('invoices');
  });

  it('wraps around from an old checkpoint at audit_reports to cover plain clients.notes and filled prompt_used before completing', async () => {
    const repo = new MultiTableRotationRepository({
      clients: [
        { id: 'c-1', values: { firstName: encrypt('Ada'), notes: 'Plain note written before Part 1' } },
      ],
      dispute_letter_revisions: [
        { id: 'rev-1', values: { content: encrypt('Letter body'), lintFindings: '[{"code":"warn"}]', promptUsed: 'Old sensitive prompt' } },
      ],
      audit_reports: [
        { id: 'ar-1', values: { reportHtml: encrypt('<html>Done</html>') } },
        { id: 'ar-2', values: { reportHtml: '<html>Plain after checkpoint</html>' } },
      ],
      invoices: [
        { id: 'inv-1', values: { description: 'Plain invoice description', refundReason: 'Plain refund reason' } },
      ],
    });
    repo.runs.set('run-old-checkpoint', {
      id: 'run-old-checkpoint',
      activeKeyId: 'k1',
      status: 'failed',
      currentTable: 'audit_reports',
      checkpointId: 'ar-1',
      scannedCount: 10,
      rotatedCount: 10,
      failureClass: 'rotation_failed',
    });

    const resumed = await runEncryptionRotation({
      repository: repo,
      cryptography: realCrypto(),
      execute: true,
      resumeRunId: 'run-old-checkpoint',
    });

    expect(resumed).toMatchObject({ status: 'completed', failureClass: null });
    expect(isCiphertextValue(repo.rows.get('clients')![0].values.notes)).toBe(true);
    expect(decrypt(repo.rows.get('clients')![0].values.notes!)).toBe('Plain note written before Part 1');
    expect(repo.rows.get('dispute_letter_revisions')![0].values.promptUsed).toBeNull();
    expect(isCiphertextValue(repo.rows.get('dispute_letter_revisions')![0].values.lintFindings)).toBe(true);
    expect(isCiphertextValue(repo.rows.get('audit_reports')![1].values.reportHtml)).toBe(true);
    expect(isCiphertextValue(repo.rows.get('invoices')![0].values.description)).toBe(true);
    expect(isCiphertextValue(repo.rows.get('invoices')![0].values.refundReason)).toBe(true);

    // Second dry run confirms nothing remains unencrypted or uncleared.
    const dryAfter = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: false });
    expect(dryAfter).toMatchObject({ status: 'completed', rotatedCount: 0, failureClass: null });
  });

  it('recovers from an interruption in the second part of a resumed run and finishes with every table fully scanned', async () => {
    const repo = new MultiTableRotationRepository({
      clients: [
        { id: 'c-1', values: { firstName: encrypt('Ada'), notes: 'Plain client note' } },
      ],
      dispute_letter_revisions: [
        { id: 'rev-1', values: { content: encrypt('Letter 1'), lintFindings: null, promptUsed: 'Prompt 1' } },
        { id: 'rev-2', values: { content: encrypt('Letter 2'), lintFindings: null, promptUsed: 'Prompt 2' } },
      ],
      audit_reports: [
        { id: 'ar-1', values: { reportHtml: '<html>Plain ar-1 before checkpoint</html>' } },
        { id: 'ar-2', values: { reportHtml: '<html>Plain ar-2 after checkpoint</html>' } },
      ],
      invoices: [
        { id: 'inv-1', values: { description: 'Plain invoice', refundReason: null } },
      ],
    });
    repo.runs.set('run-crash-part2', {
      id: 'run-crash-part2',
      activeKeyId: 'k1',
      status: 'failed',
      currentTable: 'audit_reports',
      checkpointId: 'ar-1',
      scannedCount: 5,
      rotatedCount: 5,
      failureClass: 'rotation_failed',
    });

    // Force a rotation_failed conflict on rev-2 during the second (wrap-around) pass.
    const originalCommit = repo.commitRow.bind(repo);
    let failRev2 = true;
    repo.commitRow = async (input) => {
      if (failRev2 && input.table === 'dispute_letter_revisions' && input.rowId === 'rev-2') {
        return 'conflict';
      }
      return originalCommit(input);
    };

    const interrupted = await runEncryptionRotation({
      repository: repo,
      cryptography: realCrypto(),
      execute: true,
      resumeRunId: 'run-crash-part2',
    });
    expect(interrupted).toMatchObject({ status: 'failed', failureClass: 'rotation_failed' });
    // Part 1 finished invoices, Part 2 finished clients & rev-1, stopped before rev-2.
    expect(repo.runs.get('run-crash-part2')).toMatchObject({
      status: 'failed',
      currentTable: 'dispute_letter_revisions',
      checkpointId: 'rev-1',
    });
    expect(isCiphertextValue(repo.rows.get('invoices')![0].values.description)).toBe(true);
    expect(isCiphertextValue(repo.rows.get('clients')![0].values.notes)).toBe(true);
    expect(repo.rows.get('dispute_letter_revisions')![0].values.promptUsed).toBeNull();
    expect(repo.rows.get('dispute_letter_revisions')![1].values.promptUsed).toBe('Prompt 2');

    // Now clear the conflict and resume again: must finish rev-2 AND ar-1 (and every other table).
    failRev2 = false;
    const finished = await runEncryptionRotation({
      repository: repo,
      cryptography: realCrypto(),
      execute: true,
      resumeRunId: 'run-crash-part2',
    });
    expect(finished).toMatchObject({ status: 'completed', failureClass: null });
    expect(repo.rows.get('dispute_letter_revisions')![1].values.promptUsed).toBeNull();
    expect(isCiphertextValue(repo.rows.get('audit_reports')![0].values.reportHtml)).toBe(true);
    expect(isCiphertextValue(repo.rows.get('audit_reports')![1].values.reportHtml)).toBe(true);

    const dryAfter = await runEncryptionRotation({ repository: repo, cryptography: realCrypto(), execute: false });
    expect(dryAfter).toMatchObject({ status: 'completed', rotatedCount: 0, failureClass: null });
  });
});
