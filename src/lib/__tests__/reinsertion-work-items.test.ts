import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

vi.mock('@/db/client', () => ({ db: {} }));

type Task = { clientId: string; title: string };

/** A stand-in table: the lookup finds a stored task when its title is among the where-clause parameters. */
function fakeDb(stored: Task[]) {
  const dialect = new PgDialect();
  return {
    stored,
    select: () => ({ from: () => ({ where: (condition: SQL) => ({ limit: async () => {
      const params = dialect.sqlToQuery(condition).params;
      return stored.filter(task => params.includes(task.title) && params.includes(task.clientId)).map(() => ({ id: 't' }));
    } }) }) }),
    insert: () => ({ values: async (row: Task) => { stored.push(row); } }),
  };
}
const finding = (accountIds: string[]) => ({ kind: 'reinserted', tier: 'objective', bureau: 'experian', creditorName: 'MIDLAND FUNDING', accountIds, text: 't' }) as never;

describe('createReinsertionWorkItems', () => {
  it('present, absent, present, present creates exactly one task', async () => {
    const { createReinsertionWorkItems } = await import('@/lib/credit-analysis');
    const db = fakeDb([]);
    await createReinsertionWorkItems(db as never, 'c1', [finding(['a1', 'a2'])]);
    await createReinsertionWorkItems(db as never, 'c1', [finding(['a1', 'a2', 'a3'])]);
    expect(db.stored).toHaveLength(1);
    expect(db.stored[0].title).toBe('Reinsertion on Experian: account a1');
    expect(JSON.stringify(db.stored)).not.toContain('MIDLAND');
  });

  it('does not duplicate a task created under the old last-id title', async () => {
    const { createReinsertionWorkItems } = await import('@/lib/credit-analysis');
    const db = fakeDb([{ clientId: 'c1', title: 'Reinsertion on Experian: account a2' }]);
    await createReinsertionWorkItems(db as never, 'c1', [finding(['a1', 'a2', 'a3'])]);
    expect(db.stored).toHaveLength(1);
  });

  it('keeps separate tasks for different accounts and bureaus', async () => {
    const { createReinsertionWorkItems } = await import('@/lib/credit-analysis');
    const db = fakeDb([]);
    await createReinsertionWorkItems(db as never, 'c1', [finding(['a1', 'a2']), finding(['b1', 'b2'])]);
    expect(db.stored).toHaveLength(2);
  });
});
