import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

const written = vi.hoisted(() => ({ values: undefined as unknown, conflict: undefined as unknown }));
vi.mock('@/db/client', () => ({
  db: { insert: () => ({ values: (values: unknown) => { written.values = values; return { onConflictDoUpdate: async (conflict: unknown) => { written.conflict = conflict; } }; } }) },
}));

import { upsertJsonSetting } from '@/lib/settings-service';

describe('upsertJsonSetting', () => {
  it('writes in one statement, and only replaces a row the condition allows', async () => {
    await upsertJsonSetting('k', { a: 1 }, { category: 'compliance', replaceWhen: sql`false` });

    expect(written.values).toMatchObject({ settingKey: 'k', settingValue: '{"a":1}', settingType: 'json', category: 'compliance' });
    const conflict = written.conflict as { set: { settingValue: string }; setWhere: Parameters<PgDialect['sqlToQuery']>[0] };
    expect(conflict.set.settingValue).toBe('{"a":1}');
    expect(new PgDialect().sqlToQuery(conflict.setWhere).sql).toBe('false');
  });
});
