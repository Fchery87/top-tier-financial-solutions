import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const executeMock = vi.fn();
const transactionMock = vi.fn();

vi.mock('@/db/client', () => ({
  db: { transaction: (...args: unknown[]) => transactionMock(...args) },
}));

import { saveDisputeLetter } from '@/lib/dispute-letter-workflow';

const dialect = new PgDialect();

function lockRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'dispute-1',
    status: 'draft',
    sent_at: null,
    letter_content: 'Original letter',
    reason_codes: JSON.stringify(['not_mine']),
    creditor_name: 'Acme Bank',
    original_creditor: null,
    account_number: '****1234',
    bureau: 'experian',
    identity_theft_flag: false,
    letter_context_snapshot: null,
    ...overrides,
  };
}

function renderedLockSql(): { sql: string; params: unknown[] } {
  const lockCall = executeMock.mock.calls[0];
  const { sql, params } = dialect.sqlToQuery(lockCall[0] as SQL);
  return { sql: sql.replace(/\s+/g, ' ').trim(), params };
}

const baseInput = {
  disputeId: 'dispute-1',
  content: 'Please verify this account with Acme Bank.',
  source: 'manual' as const,
  actorUserId: 'operator-1',
  acknowledgeWarnings: false,
};

describe('saveDisputeLetter lockDispute SQL (Postgres 42702 / 0A000 regression)', () => {
  const tx = {
    execute: executeMock,
    select: vi.fn(() => ({
      from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [{ revision: 1 }] }) }) }),
    })),
    update: vi.fn(() => ({ set: () => ({ where: async () => undefined }) })),
    insert: vi.fn(() => ({ values: async () => undefined })),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    transactionMock.mockImplementation(async (operation: (t: typeof tx) => unknown) => operation(tx));
  });

  it('locks only the disputes row so the LEFT JOIN does not trigger 0A000', async () => {
    executeMock.mockResolvedValue({ rows: [lockRow()] });
    await saveDisputeLetter(baseInput);

    const { sql, params } = renderedLockSql();
    expect(sql).toMatch(/FOR UPDATE OF disputes\s*$/);
    expect(sql).not.toMatch(/FOR UPDATE\s*$/);
    expect(sql).toContain('LEFT JOIN negative_items ON negative_items.id = disputes.negative_item_id');
    expect(params).toEqual(['dispute-1']);
  });

  it('qualifies every selected column so shared names do not trigger 42702', async () => {
    executeMock.mockResolvedValue({ rows: [lockRow()] });
    await saveDisputeLetter(baseInput);

    const { sql } = renderedLockSql();
    const selectList = sql.slice(sql.indexOf('SELECT') + 'SELECT'.length, sql.indexOf(' FROM '));
    const columns = selectList.split(',').map((column) => column.trim());

    for (const column of [
      'disputes.id',
      'disputes.status',
      'disputes.sent_at',
      'disputes.letter_content',
      'disputes.reason_codes',
      'disputes.creditor_name',
      'negative_items.original_creditor AS original_creditor',
      'disputes.account_number',
      'disputes.bureau',
      'disputes.letter_context_snapshot',
    ]) {
      expect(columns).toContain(column);
    }
    // No bare (unqualified) column references remain, apart from literals.
    for (const column of columns) {
      expect(column.startsWith('false AS') || column.includes('.')).toBe(true);
    }
  });

  it('saves when negative_item_id is populated (original_creditor present)', async () => {
    executeMock.mockResolvedValue({ rows: [lockRow({ original_creditor: 'Original Co' })] });
    const result = await saveDisputeLetter(baseInput);
    expect(result.kind).toBe('saved');
  });

  it('saves when negative_item_id is NULL (LEFT JOIN yields null original_creditor)', async () => {
    executeMock.mockResolvedValue({ rows: [lockRow({ original_creditor: null })] });
    const result = await saveDisputeLetter(baseInput);
    expect(result.kind).toBe('saved');
  });

  it('refuses replacement text shaped like a stored envelope, which would be saved as is and never open', async () => {
    executeMock.mockResolvedValue({ rows: [lockRow()] });
    const envelope = `v3:retired_key:${'c'.repeat(24)}:${'d'.repeat(32)}:${'e'.repeat(32)}`;
    for (const content of [envelope, envelope.slice(0, -1)]) {
      expect(await saveDisputeLetter({ ...baseInput, content, acknowledgeWarnings: true })).toMatchObject({ kind: 'blocked', findings: [{ code: 'encrypted_text' }] });
    }
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
  });

  describe('a current letter that cannot be read', () => {
    const unreadable = `v3:retired_key:${'c'.repeat(24)}:${'d'.repeat(32)}:${'e'.repeat(32)}`;

    it('can be replaced', async () => {
      executeMock.mockResolvedValue({ rows: [lockRow({ letter_content: unreadable })] });
      const result = await saveDisputeLetter(baseInput);
      expect(result).toMatchObject({ kind: 'saved', content: baseInput.content, revision: 2 });
    });

    it('is not in a conflict answer, as text or as stored bytes', async () => {
      executeMock.mockResolvedValue({ rows: [lockRow({ letter_content: unreadable })] });
      expect(await saveDisputeLetter({ ...baseInput, expectedRevision: 0 })).toEqual({ kind: 'conflict', currentContent: null, currentRevision: 1 });
      expect(tx.update).not.toHaveBeenCalled();
    });
  });

  it('returns immutable (route maps to 409) and writes nothing for a sent dispute', async () => {
    executeMock.mockResolvedValue({
      rows: [lockRow({ status: 'sent', sent_at: new Date('2026-01-01T00:00:00Z') })],
    });
    const result = await saveDisputeLetter(baseInput);
    expect(result).toEqual({ kind: 'immutable' });
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
  });
});
