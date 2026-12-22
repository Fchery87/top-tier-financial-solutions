vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({
  transaction: vi.fn(),
  select: vi.fn(),
  insert: vi.fn(),
}));

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const logMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({
  db: dbMock,
}));

vi.mock('@/lib/admin-session', () => ({
  requireCapability: requireCapabilityMock,
}));

vi.mock('@/lib/server-logger', () => ({ logServerEvent: logMock }));

const entry = {
  negativeItemId: 'item-1',
  bureaus: ['experian'],
  reasonCode: 'not_mine',
  reasonText: 'Not my account',
  evidenceDocumentIds: [],
  addedById: 'staff-1',
  addedAt: '2026-01-01T00:00:00.000Z',
};

const post = (body: unknown) => new NextRequest('http://localhost/api/workspace/dispute-cycles', { method: 'POST', body: JSON.stringify(body) });
const validBody = { client_id: 'client-1', service_engagement_id: 'engagement-1', cycle_number: 1, item_selection: [entry] };

describe('POST /api/workspace/dispute-cycles', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(run => run(dbMock));
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 'staff@example.com', role: 'staff' });
  });

  it('creates a canonical dispute cycle record for an engagement', async () => {
    const { POST } = await import('@/app/api/workspace/dispute-cycles/route');
    const created = [{
      id: 'cycle-1',
      clientId: 'client-1',
      serviceEngagementId: 'engagement-1',
      cycleNumber: 1,
      status: 'draft',
      itemSelection: JSON.stringify([entry]),
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    }];

    const items = queryChain([{ id: 'item-1' }]);
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'engagement-1', clientId: 'client-1' }]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(items);
    dbMock.insert.mockReturnValue(queryChain(created));

    const response = await POST(post(validBody));
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(dbMock.transaction).toHaveBeenCalledOnce();
    expect(items.for).toHaveBeenCalledWith('update');
    expect(items.for).toHaveBeenCalledBefore(dbMock.insert);
    expect(requireCapabilityMock).toHaveBeenCalledWith('disputes:write');
    expect(body).toMatchObject({
      id: 'cycle-1',
      client_id: 'client-1',
      service_engagement_id: 'engagement-1',
      cycle_number: 1,
      status: 'draft',
      item_selection: [entry],
    });
  }, 30000);

  it('blocks creating a Dispute Cycle draft without item selection', async () => {
    const { POST } = await import('@/app/api/workspace/dispute-cycles/route');

    const response = await POST(post({ ...validBody, item_selection: [] }));
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body).toEqual({
      code: 'DISPUTE_CYCLE_ITEM_SELECTION_REQUIRED',
      error: 'Dispute Cycle drafts require at least one selected item',
    });
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  }, 30000);

  it('blocks a selection entry without bureaus or reason', async () => {
    const { POST } = await import('@/app/api/workspace/dispute-cycles/route');
    const response = await POST(post({ ...validBody, item_selection: ['item-1'] }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: 'DISPUTE_CYCLE_ITEM_SELECTION_INVALID', error: 'A selected item is missing its bureaus or reason' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('returns 409 with the existing id when the engagement already has a draft', async () => {
    const { POST } = await import('@/app/api/workspace/dispute-cycles/route');
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'engagement-1', clientId: 'client-1' }]))
      .mockReturnValueOnce(queryChain([{ id: 'existing-draft', cycleNumber: 1, itemSelection: '[]' }]));

    const response = await POST(post(validBody));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: 'DISPUTE_CYCLE_DRAFT_EXISTS', error: 'This engagement already has a draft dispute cycle', id: 'existing-draft' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('returns 409 instead of 500 when a concurrent draft wins the unique index, without logging the driver error', async () => {
    const { POST } = await import('@/app/api/workspace/dispute-cycles/route');
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'engagement-1', clientId: 'client-1' }]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([{ id: 'item-1' }]))
      .mockReturnValueOnce(queryChain([{ id: 'raced-draft', cycleNumber: 1, itemSelection: '[]' }]));
    const insert = queryChain([]);
    const driverError = Object.assign(new Error('duplicate key value: params client-1'), { code: '23505', constraint: 'dispute_cycles_one_draft_per_engagement' });
    (insert as { then: unknown }).then = (_resolve: unknown, reject: (reason: unknown) => void) => reject(driverError);
    dbMock.insert.mockReturnValue(insert);

    const response = await POST(post(validBody));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: 'DISPUTE_CYCLE_DRAFT_EXISTS', error: 'This engagement already has a draft dispute cycle', id: 'raced-draft' });
    expect(logMock).not.toHaveBeenCalled();
  });

  it('still returns 409 DISPUTE_CYCLE_DRAFT_EXISTS with id null when the raced draft cannot be re-read', async () => {
    const { POST } = await import('@/app/api/workspace/dispute-cycles/route');
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'engagement-1', clientId: 'client-1' }]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([{ id: 'item-1' }]))
      .mockReturnValueOnce(queryChain([]));
    const insert = queryChain([]);
    (insert as { then: unknown }).then = (_resolve: unknown, reject: (reason: unknown) => void) => reject({ code: '23505', constraint: 'dispute_cycles_one_draft_per_engagement' });
    dbMock.insert.mockReturnValue(insert);

    const response = await POST(post(validBody));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: 'DISPUTE_CYCLE_DRAFT_EXISTS', error: 'This engagement already has a draft dispute cycle', id: null });
    expect(logMock).not.toHaveBeenCalled();
  });

  it('logs other failures without the driver error', async () => {
    const { POST } = await import('@/app/api/workspace/dispute-cycles/route');
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'engagement-1', clientId: 'client-1' }]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([{ id: 'item-1' }]));
    const insert = queryChain([]);
    (insert as { then: unknown }).then = (_resolve: unknown, reject: (reason: unknown) => void) => reject(Object.assign(new Error('boom params'), { code: '23503' }));
    dbMock.insert.mockReturnValue(insert);

    const response = await POST(post(validBody));
    expect(response.status).toBe(500);
    expect(logMock).toHaveBeenCalledTimes(1);
    expect(logMock.mock.calls[0][0]).not.toHaveProperty('error');
  });

  it('refuses a selection naming another client\'s item with 400 INVALID_VALUE and inserts nothing', async () => {
    const { POST } = await import('@/app/api/workspace/dispute-cycles/route');
    const items = queryChain([{ id: 'item-1' }]);
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'engagement-1', clientId: 'client-1' }]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(items);

    const response = await POST(post({ ...validBody, item_selection: [entry, { ...entry, negativeItemId: 'foreign-item' }] }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: 'INVALID_VALUE', error: 'A selected item does not belong to this client' });
    expect(dbMock.insert).not.toHaveBeenCalled();

    const where = new PgDialect().sqlToQuery(items.where.mock.calls[0][0] as SQL);
    expect(where.sql).toContain('"negative_items"."client_id" = $');
    expect(where.params).toContain('client-1');
    expect(where.params).toEqual(expect.arrayContaining(['item-1', 'foreign-item']));
  });

  const typed = (item_kind: string, item_id: string, bureau: string) => ({ item_kind, item_id, bureau, reason_code: 'not_mine', reason_text: 'Not mine' });
  const beforeItems = () => dbMock.select
    .mockReturnValueOnce(queryChain([{ id: 'engagement-1', clientId: 'client-1' }]))
    .mockReturnValueOnce(queryChain([]));
  const stored = { id: 'cycle-1', clientId: 'client-1', serviceEngagementId: 'engagement-1', cycleNumber: 1, status: 'draft', itemSelection: '[]', createdAt: new Date(), updatedAt: new Date() };

  it.each([
    ['personal_info', 'pi-1', 'equifax'],
    ['inquiry', 'inq-1', 'experian'],
  ])('enrolls a %s item the client owns', async (kind, id, bureau) => {
    const { POST } = await import('@/app/api/workspace/dispute-cycles/route');
    beforeItems().mockReturnValueOnce(queryChain([{ id }]));
    dbMock.insert.mockReturnValue(queryChain([stored]));
    expect((await POST(post({ ...validBody, item_selection: [typed(kind, id, bureau)] }))).status).toBe(201);
    expect(dbMock.insert).toHaveBeenCalledOnce();
  });

  it.each(['lexisnexis', 'innovis', 'sagestream', 'ars', 'corelogic', 'chexsystems', 'ews'])('enrolls a %s secondary-bureau item', async (agency) => {
    const { POST } = await import('@/app/api/workspace/dispute-cycles/route');
    beforeItems();
    dbMock.insert.mockReturnValue(queryChain([stored]));
    expect((await POST(post({ ...validBody, item_selection: [typed('secondary_bureau', agency, agency)] }))).status).toBe(201);
  });

  it.each(['personal_info', 'inquiry'])('refuses another client\'s %s id with 400', async (kind) => {
    const { POST } = await import('@/app/api/workspace/dispute-cycles/route');
    beforeItems().mockReturnValueOnce(queryChain([]));
    const response = await POST(post({ ...validBody, item_selection: [typed(kind, 'foreign', 'experian')] }));
    expect(response.status).toBe(400);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('refuses an unknown bureau with 400', async () => {
    const { POST } = await import('@/app/api/workspace/dispute-cycles/route');
    const response = await POST(post({ ...validBody, item_selection: [typed('inquiry', 'inq-1', 'acme')] }));
    expect(response.status).toBe(400);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });
});
