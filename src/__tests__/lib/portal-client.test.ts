// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));

describe('findPortalClientId', () => {
  beforeEach(() => vi.resetAllMocks());

  it('prefers a non-archived client, then the oldest, then the lowest id', async () => {
    const chain = queryChain([{ id: 'client-live' }]);
    dbMock.select.mockReturnValueOnce(chain);
    const { findPortalClientId } = await import('@/lib/portal/client');

    expect(await findPortalClientId('user-1')).toBe('client-live');

    const dialect = new PgDialect();
    const order = (chain.orderBy.mock.calls[0] as unknown[]).map((part) => dialect.sqlToQuery(part as never).sql);
    expect(order[0]).toMatch(/"archived_at" is not null/);
    expect(order[1]).toBe('"clients"."created_at" asc');
    expect(order[2]).toBe('"clients"."id" asc');
    const where = dialect.sqlToQuery(chain.where.mock.calls[0][0]);
    expect(where.params).toEqual(['user-1']);
  });

  it('returns null for a user with no client record', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    const { findPortalClientId } = await import('@/lib/portal/client');
    expect(await findPortalClientId('user-2')).toBeNull();
  });
});
