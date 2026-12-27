// @vitest-environment node

import { describe, expect, it } from 'vitest';
import {
  ENCRYPTION_ROTATION_TABLES,
  formatEncryptionRotationSummary,
  runEncryptionRotation,
  type EncryptionRotationCommit,
  type EncryptionRotationRepository,
  type EncryptionRotationRun,
  type EncryptionRotationTable,
} from '@/lib/encryption-rotation';
import { ENCRYPTED_FIELDS } from '@/lib/db-encryption';
import { ROTATION_SOURCES, updateRotationRow } from '@/lib/encryption-rotation-store';
import { PgDialect } from 'drizzle-orm/pg-core';

const TABLE: EncryptionRotationTable = 'clients';

describe('encryption rotation', () => {
  it('covers secret settings, consumer profiles and personal info disputes', () => {
    expect(ENCRYPTION_ROTATION_TABLES).toEqual(expect.arrayContaining([
      'system_settings',
      'consumer_profiles',
      'personal_info_disputes',
      'public_records',
      'deletion_charges',
    ]));
  });

  it('encrypts legacy plaintext values it finds', async () => {
    const repository = createRepository([{ id: 'p-1', values: { value: 'Jane Doe', employer: null } }]);

    await runEncryptionRotation({ repository, cryptography: testCryptography, execute: true, runId: 'run-plain' });

    expect(repository.rows[0].values.value).toBe('v3:active-key:Jane Doe');
  });

  // disputes.creditor_name was written in plaintext before issue #86; rotation is what encrypts those rows.
  it('covers existing plaintext disputes.creditor_name rows', async () => {
    expect(ENCRYPTION_ROTATION_TABLES).toContain('disputes');
    expect(ROTATION_SOURCES.disputes.columns).toHaveProperty('creditorName');
    const repository = createRepository([{ id: 'd-1', values: { creditorName: 'Acme Bank' } }], 'disputes');

    await runEncryptionRotation({ repository, cryptography: testCryptography, execute: true, runId: 'run-disputes' });

    expect(repository.rows[0].values.creditorName).toBe('v3:active-key:Acme Bank');
  });

  it.each([
    ['legacy plain JSON disputed fields', '{"balance":"500"}', 'v3:active-key:{"balance":"500"}'],
    ['encrypted disputed fields under an old key', 'legacy:{"items":{}}', 'v3:active-key:{"items":{}}'],
  ])('rotates %s', async (_name, stored, expected) => {
    const repository = createRepository([{ id: 'd-1', values: { disputedFields: stored, letterContextSnapshot: null } }], 'disputes');

    await runEncryptionRotation({ repository, cryptography: testCryptography, execute: true, runId: 'run-fields' });

    expect(repository.rows[0].values).toEqual({ disputedFields: expected, letterContextSnapshot: null });
  });

  it('rotates only the encrypted facts inside a letter context snapshot', async () => {
    const snapshot = JSON.stringify({ version: 1, items: [{ id: 'a', bureauTemplate: 'first_dispute', bureauTemplateFacts: 'legacy:facts' }, { id: 'b' }], bureauTemplateFacts: 'legacy:root' });
    const repository = createRepository([{ id: 'd-1', values: { letterContextSnapshot: snapshot } }], 'disputes');

    await runEncryptionRotation({ repository, cryptography: testCryptography, execute: true, runId: 'run-snapshot' });

    expect(JSON.parse(repository.rows[0].values.letterContextSnapshot!)).toEqual({
      version: 1,
      items: [{ id: 'a', bureauTemplate: 'first_dispute', bureauTemplateFacts: 'v3:active-key:facts' }, { id: 'b' }],
      bureauTemplateFacts: 'v3:active-key:root',
    });
  });

  it.each([
    ['a snapshot without facts', '{"version": 1,  "items": [{"id":"a"}]}'],
    ['an unparseable snapshot', '{"version": 1, "items": [ legacy:'],
  ])('leaves %s byte for byte alone', async (_name, snapshot) => {
    const repository = createRepository([{ id: 'd-1', values: { letterContextSnapshot: snapshot } }], 'disputes');

    await runEncryptionRotation({ repository, cryptography: testCryptography, execute: true, runId: 'run-untouched' });

    expect(repository.rows[0].values.letterContextSnapshot).toBe(snapshot);
  });

  it('covers every column the app encrypts', () => {
    const snake = (name: string) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`) as EncryptionRotationTable;
    for (const [table, fields] of Object.entries(ENCRYPTED_FIELDS)) {
      expect(ENCRYPTION_ROTATION_TABLES).toContain(snake(table));
      expect(Object.keys(ROTATION_SOURCES[snake(table)].columns)).toEqual(expect.arrayContaining([...fields]));
    }
  });

  it('keeps an edit saved between the read and the write, and encrypts the edited value', async () => {
    const repository = createRepository([{ id: 'client-1', values: { firstName: 'legacy:Jordan' } }]);
    repository.beforeCommit = (attempt) => { if (attempt === 1) repository.rows[0].values.firstName = 'legacy:Edited'; };

    const result = await runEncryptionRotation({ repository, cryptography: testCryptography, execute: true, runId: 'run-1' });

    expect(result).toMatchObject({ status: 'completed', scannedCount: 1, rotatedCount: 1 });
    expect(repository.rows[0].values.firstName).toBe('v3:active-key:Edited');
  });

  it('moves past a row deleted between the read and the write', async () => {
    const repository = createRepository([{ id: 'client-1', values: { firstName: 'legacy:Jordan' } }, { id: 'client-2', values: { firstName: 'legacy:Alex' } }]);
    repository.beforeCommit = (attempt) => { if (attempt === 1) repository.rows.shift(); };

    const result = await runEncryptionRotation({ repository, cryptography: testCryptography, execute: true, runId: 'run-1' });

    expect(result).toMatchObject({ status: 'completed', scannedCount: 2, rotatedCount: 1 });
    expect(repository.rows.map((row) => row.values.firstName)).toEqual(['v3:active-key:Alex']);
  });

  it('stops before a row that keeps changing, so a resume starts at that row', async () => {
    const repository = createRepository([{ id: 'client-1', values: { firstName: 'legacy:A' } }, { id: 'client-2', values: { firstName: 'legacy:B' } }]);
    repository.beforeCommit = (attempt) => { if (attempt > 1) repository.rows[1].values.firstName = `legacy:edit-${attempt}`; };

    const result = await runEncryptionRotation({ repository, cryptography: testCryptography, execute: true, runId: 'run-1' });

    expect(result).toMatchObject({ status: 'failed', failureClass: 'rotation_failed', scannedCount: 1, rotatedCount: 1 });
    expect(repository.runs.get('run-1')).toMatchObject({ status: 'failed', checkpointId: 'client-1' });

    repository.beforeCommit = undefined;
    await expect(runEncryptionRotation({ repository, cryptography: testCryptography, execute: true, resumeRunId: 'run-1' }))
      .resolves.toMatchObject({ status: 'completed', scannedCount: 4, rotatedCount: 2 });
  });

  it('writes a row only while it still holds the values that were read', async () => {
    let condition: Parameters<PgDialect['sqlToQuery']>[0] | undefined;
    const returned: Array<Array<{ id: string }>> = [[{ id: 'i-1' }], []];
    const tx = { update: () => ({ set: () => ({ where: (where: typeof condition) => { condition = where; return { returning: async () => returned.shift() }; } }) }) };
    const write = () => updateRotationRow(tx as unknown as Parameters<typeof updateRotationRow>[0], {
      table: 'negative_items', rowId: 'i-1', values: { originalCreditor: 'new' }, expected: { originalCreditor: 'as-read' },
    });

    expect(await write()).toBe(true);
    const query = new PgDialect().sqlToQuery(condition!);
    expect(query.sql).toBe('("negative_items"."id" = $1 and "negative_items"."original_creditor" = $2)');
    expect(query.params).toEqual(['i-1', 'as-read']);
    expect(await write()).toBe(false);
  });

  it('does not write a run, row, or checkpoint during a dry run', async () => {
    const repository = createRepository([{ id: 'client-1', values: { firstName: 'legacy:Jordan' } }]);

    const result = await runEncryptionRotation({
      repository,
      cryptography: testCryptography,
      execute: false,
    });

    expect(result).toMatchObject({ status: 'completed', scannedCount: 1, rotatedCount: 1 });
    expect(repository.writeCount).toBe(0);
    expect(repository.rows[0].values.firstName).toBe('legacy:Jordan');
  });

  it('upgrades legacy encrypted values to the active v3 key', async () => {
    const repository = createRepository([{ id: 'client-1', values: { firstName: 'legacy:Jordan' } }]);

    await runEncryptionRotation({
      repository,
      cryptography: testCryptography,
      execute: true,
      runId: 'run-1',
    });

    expect(repository.rows[0].values.firstName).toBe('v3:active-key:Jordan');
    expect(repository.runs.get('run-1')).toMatchObject({
      status: 'completed',
      scannedCount: 1,
      rotatedCount: 1,
    });
    expect(repository.tableAdvances).not.toContain(null);
  });

  it('resumes at the saved table and primary-key checkpoint and then sweeps prior rows before completing', async () => {
    const repository = createRepository([
      { id: 'client-1', values: { firstName: 'legacy:Jordan' } },
      { id: 'client-2', values: { firstName: 'legacy:Alex' } },
    ]);
    repository.runs.set('run-1', {
      id: 'run-1',
      activeKeyId: 'active-key',
      status: 'running',
      currentTable: TABLE,
      checkpointId: 'client-1',
      scannedCount: 1,
      rotatedCount: 1,
      failureClass: null,
    });

    await runEncryptionRotation({
      repository,
      cryptography: testCryptography,
      execute: true,
      resumeRunId: 'run-1',
    });

    const clientFetches = repository.fetches.filter((fetch) => fetch.table === TABLE);
    expect(clientFetches[0]).toEqual({ table: TABLE, afterId: 'client-1' });
    expect(clientFetches).toContainEqual({ table: TABLE, afterId: null });
    expect(repository.rows.map((row) => row.values.firstName)).toEqual([
      'v3:active-key:Jordan',
      'v3:active-key:Alex',
    ]);
  });

  it('preserves a row and marks the run failed when ciphertext cannot decrypt', async () => {
    const repository = createRepository([{ id: 'client-1', values: { firstName: 'legacy:unavailable' } }]);

    const result = await runEncryptionRotation({
      repository,
      cryptography: {
        ...testCryptography,
        decrypt: () => {
          throw new Error('Jordan plaintext must never be exposed');
        },
      },
      execute: true,
      runId: 'run-1',
    });

    expect(result).toMatchObject({ status: 'failed', failureClass: 'decryption_failed' });
    expect(repository.rows[0].values.firstName).toBe('legacy:unavailable');
    expect(repository.runs.get('run-1')).toMatchObject({
      status: 'failed',
      failureClass: 'decryption_failed',
    });
  });

  it('fails closed for a malformed legacy CBC candidate instead of encrypting it as plaintext', async () => {
    const malformedLegacyValue = `${'a'.repeat(32)}:not-valid-ciphertext`;
    const repository = createRepository([{ id: 'client-1', values: { firstName: malformedLegacyValue } }]);

    const result = await runEncryptionRotation({
      repository,
      cryptography: {
        ...testCryptography,
        isCiphertext: () => false,
        decrypt: () => {
          throw new Error('ciphertext parse failure');
        },
      },
      execute: true,
      runId: 'run-1',
    });

    expect(result).toMatchObject({ status: 'failed', failureClass: 'decryption_failed' });
    expect(repository.rows[0].values.firstName).toBe(malformedLegacyValue);
  });

  it('refuses to resume when the active key differs from the saved run', async () => {
    const repository = createRepository([]);
    repository.runs.set('run-1', {
      id: 'run-1',
      activeKeyId: 'retired-key',
      status: 'running',
      currentTable: TABLE,
      checkpointId: null,
      scannedCount: 0,
      rotatedCount: 0,
      failureClass: null,
    });

    await expect(runEncryptionRotation({
      repository,
      cryptography: testCryptography,
      execute: true,
      resumeRunId: 'run-1',
    })).rejects.toThrow('active key does not match');
    expect(repository.writeCount).toBe(0);
  });

  it('formats aggregate status without including values, ciphertext, or keys', () => {
    const output = formatEncryptionRotationSummary({
      runId: 'run-1',
      status: 'failed',
      scannedCount: 3,
      rotatedCount: 2,
      failureClass: 'decryption_failed',
    });

    expect(output).toBe('Encryption rotation run run-1: failed; scanned=3; rotated=2; failure=decryption_failed');
    expect(output).not.toContain('Jordan');
    expect(output).not.toContain('v3:');
    expect(output).not.toContain('active-key');
  });
});

const testCryptography = {
  activeKeyId: 'active-key',
  encrypt: (value: string) => `v3:active-key:${value}`,
  decrypt: (value: string) => value.replace(/^legacy:/, ''),
  isCiphertext: (value: string) => value.startsWith('legacy:') || value.startsWith('v3:'),
};

type TestRow = { id: string; values: Record<string, string | null> };

function createRepository(rows: TestRow[], table: EncryptionRotationTable = TABLE): TestRepository {
  return new TestRepository(rows, table);
}

class TestRepository implements EncryptionRotationRepository {
  readonly rows: TestRow[];
  readonly runs = new Map<string, EncryptionRotationRun>();
  readonly fetches: Array<{ table: EncryptionRotationTable; afterId: string | null }> = [];
  readonly tableAdvances: Array<EncryptionRotationTable | null> = [];
  writeCount = 0;
  /** Runs before each commit with its number, to edit rows as another user would. */
  beforeCommit: ((attempt: number) => void) | undefined;
  private commits = 0;

  constructor(rows: TestRow[], private readonly table: EncryptionRotationTable) {
    this.rows = rows;
  }

  async findRun(runId: string): Promise<EncryptionRotationRun | null> {
    return this.runs.get(runId) ?? null;
  }

  async createRun(run: EncryptionRotationRun): Promise<void> {
    this.writeCount += 1;
    this.runs.set(run.id, run);
  }

  async fetchRows(input: {
    table: EncryptionRotationTable;
    afterId: string | null;
    limit: number;
  }): Promise<TestRow[]> {
    this.fetches.push({ table: input.table, afterId: input.afterId });
    if (input.table !== this.table) return [];

    return this.rows
      .filter((row) => input.afterId === null || row.id > input.afterId)
      .slice(0, input.limit)
      .map((row) => ({ id: row.id, values: { ...row.values } }));
  }

  async fetchRow(input: { rowId: string }): Promise<TestRow | null> {
    const row = this.rows.find((candidate) => candidate.id === input.rowId);
    return row ? { id: row.id, values: { ...row.values } } : null;
  }

  async commitRow(input: EncryptionRotationCommit): Promise<'committed' | 'conflict'> {
    this.commits += 1;
    this.beforeCommit?.(this.commits);
    const row = this.rows.find((candidate) => candidate.id === input.rowId);
    const fields = Object.keys(input.values);
    if (fields.length > 0) {
      if (!row || fields.some((field) => row.values[field] !== input.expected[field])) return 'conflict';
      row.values = { ...row.values, ...input.values };
    }
    this.writeCount += 1;
    const run = this.runs.get(input.runId);
    if (!run) throw new Error('missing test run');
    this.runs.set(input.runId, {
      ...run,
      currentTable: input.table,
      checkpointId: input.rowId,
      scannedCount: input.scannedCount,
      rotatedCount: input.rotatedCount,
    });
    return 'committed';
  }

  async advanceTable(input: {
    runId: string;
    nextTable: EncryptionRotationTable | null;
    scannedCount: number;
    rotatedCount: number;
  }): Promise<void> {
    this.writeCount += 1;
    this.tableAdvances.push(input.nextTable);
    const run = this.runs.get(input.runId);
    if (!run) throw new Error('missing test run');
    this.runs.set(input.runId, {
      ...run,
      currentTable: input.nextTable,
      checkpointId: null,
      scannedCount: input.scannedCount,
      rotatedCount: input.rotatedCount,
    });
  }

  async failRun(input: {
    runId: string;
    failureClass: 'decryption_failed' | 'rotation_failed';
    scannedCount: number;
    rotatedCount: number;
  }): Promise<void> {
    this.writeCount += 1;
    const run = this.runs.get(input.runId);
    if (!run) throw new Error('missing test run');
    this.runs.set(input.runId, {
      ...run,
      status: 'failed',
      failureClass: input.failureClass,
      scannedCount: input.scannedCount,
      rotatedCount: input.rotatedCount,
    });
  }

  async completeRun(input: {
    runId: string;
    scannedCount: number;
    rotatedCount: number;
  }): Promise<void> {
    this.writeCount += 1;
    const run = this.runs.get(input.runId);
    if (!run) throw new Error('missing test run');
    this.runs.set(input.runId, {
      ...run,
      status: 'completed',
      currentTable: null,
      checkpointId: null,
      failureClass: null,
      scannedCount: input.scannedCount,
      rotatedCount: input.rotatedCount,
    });
  }
}
