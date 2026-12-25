import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const state = vi.hoisted(() => ({
  approval: null as null | Record<string, unknown>,
  dispute: null as null | Record<string, unknown>,
  written: [{ id: 'approval-1' }] as unknown[],
  updates: [] as unknown[],
  inserts: [] as unknown[],
}));
vi.mock('@/db/client', () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => {
            const name = String((table as Record<symbol, unknown>)[Symbol.for('drizzle:Name')]);
            const row = name === 'disputes' ? state.dispute : state.approval;
            return row ? [row] : [];
          },
        }),
      }),
    }),
    insert: () => ({ values: (values: unknown) => ({ returning: async () => { state.inserts.push(values); return [values]; } }) }),
    update: () => ({ set: () => ({ where: (condition: unknown) => ({ returning: async () => { state.updates.push(condition); return state.written; } }) }) }),
  },
}));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock('@/lib/portal/client', () => ({ findPortalClientId: vi.fn(async () => 'client-1') }));
vi.mock('@/lib/portal-session', () => ({ getPortalSessionUser: vi.fn(async () => ({ id: 'user-1' })) }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));

import { POST } from '@/app/api/portal/letters/approve/route';

const post = (body: Record<string, string | undefined>) =>
  POST(new Request('http://localhost/api/portal/letters/approve', { method: 'POST', body: JSON.stringify(body) }) as never);
const both = [{ approval_id: 'approval-1' }, { dispute_id: 'dispute-1' }];

describe('POST /api/portal/letters/approve after sending', () => {
  beforeEach(() => {
    state.approval = { id: 'approval-1', clientId: 'client-1', disputeId: 'dispute-1', status: 'pending', approvedAt: null };
    state.dispute = { id: 'dispute-1', clientId: 'client-1', round: 1, status: 'draft' };
    state.written = [{ id: 'approval-1' }];
    state.updates = [];
    state.inserts = [];
  });

  const request = (body: (typeof both)[number]) => {
    if (!body.approval_id) state.approval = null;
    return post(body);
  };

  it.each(['draft', 'ready', null])('records approval while the letter is %s', async (status) => {
    for (const body of both) {
      state.approval = { id: 'approval-1', clientId: 'client-1', disputeId: 'dispute-1', status: 'pending', approvedAt: null };
      state.dispute!.status = status;
      expect((await request(body)).status).toBe(200);
    }
  });

  it.each(['sent', 'in_progress', 'responded', 'withdrawn'])('refuses once the letter is %s, writing nothing', async (status) => {
    for (const body of both) {
      state.approval = { id: 'approval-1', clientId: 'client-1', disputeId: 'dispute-1', status: 'pending', approvedAt: null };
      state.dispute!.status = status;
      const response = await request(body);
      expect(response.status).toBe(409);
      expect((await response.json()).error).toBe('This letter has already been sent or withdrawn, so it cannot be approved.');
    }
    expect(state.updates).toHaveLength(0);
    expect(state.inserts).toHaveLength(0);
  });

  it('refuses when the letter is sent between the read and the write', async () => {
    state.written = [];
    expect((await post({ approval_id: 'approval-1' })).status).toBe(409);
    const { sql, params } = new PgDialect().sqlToQuery(state.updates[0] as SQL);
    expect(sql).toMatch(/exists \(select 1 from "disputes"/);
    expect(sql).toMatch(/"disputes"\."status" is null or "disputes"\."status" in \(\$\d+, \$\d+\)/);
    expect(params).toEqual(expect.arrayContaining(['approval-1', 'dispute-1', 'client-1', 'draft', 'ready']));
  });

  it.each(both)('does not touch another client\'s letter (%j)', async (body) => {
    state.dispute!.clientId = 'client-2';
    expect((await request(body)).status).toBe(404);
    expect(state.updates).toHaveLength(0);
    expect(state.inserts).toHaveLength(0);
  });
});
