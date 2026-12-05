// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), delete: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const activityMock = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: activityMock }));

import { POST } from '@/app/api/workspace/clients/[id]/scores/route';
import { DELETE } from '@/app/api/workspace/clients/[id]/scores/[entryId]/route';

const ctx = { params: Promise.resolve({ id: 'client-1' }) };
const itemCtx = { params: Promise.resolve({ id: 'client-1', entryId: 'e1' }) };
const today = new Date().toISOString().slice(0, 10);
const post = (body: unknown) => new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify(body) });
const del = () => new NextRequest('http://localhost/x', { method: 'DELETE' });

beforeEach(() => {
  vi.resetAllMocks();
  requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
});

describe('POST manual score', () => {
  it('requires clients:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    expect((await POST(post({}), ctx)).status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('clients:write');
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('rejects invalid bodies with 400', async () => {
    expect((await POST(post({ recordedOn: today, sourceLabel: 'x' }), ctx)).status).toBe(400);
    expect((await POST(post({ recordedOn: '2999-01-01', experian: 640, sourceLabel: 'x' }), ctx)).status).toBe(400);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON with 400', async () => {
    const bad = new NextRequest('http://localhost/x', { method: 'POST', body: '{not json' });
    expect((await POST(bad, ctx)).status).toBe(400);
  });

  it('returns the validation message to the form', async () => {
    const response = await POST(post({ recordedOn: today, experian: 900, sourceLabel: 'x' }), ctx);
    expect(typeof (await response.json()).error).toBe('string');
  });

  it('still returns 201 when the activity log write fails, and logs only the entry id', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }]));
    dbMock.insert.mockReturnValueOnce(queryChain([]));
    activityMock.mockRejectedValueOnce(new Error('log down'));
    const response = await POST(post({ recordedOn: today, experian: 640, sourceLabel: 'Secret label' }), ctx);
    expect(response.status).toBe(201);
    activityMock.mockResolvedValue(undefined);
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }]));
    dbMock.insert.mockReturnValueOnce(queryChain([]));
    await POST(post({ recordedOn: today, experian: 640, sourceLabel: 'Secret label' }), ctx);
    const metadata = activityMock.mock.calls[1][1].metadata;
    expect(Object.keys(metadata)).toEqual(['entryId']);
  });

  it('404s for an unknown client', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    expect((await POST(post({ recordedOn: today, experian: 640, sourceLabel: 'x' }), ctx)).status).toBe(404);
  });

  it('inserts a manual_entry row at noon UTC and audits the actor', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }]));
    const chain = queryChain([]);
    dbMock.insert.mockReturnValueOnce(chain);
    const response = await POST(post({ recordedOn: '2026-03-01', transunion: 640, equifax: 661, sourceLabel: 'App', note: 'hi' }), ctx);
    expect(response.status).toBe(201);
    const values = chain.values.mock.calls[0][0];
    expect(values).toMatchObject({ clientId: 'client-1', source: 'manual_entry', averageScore: 651, notes: 'App — hi', scoreExperian: null });
    expect(values.recordedAt.toISOString()).toBe('2026-03-01T12:00:00.000Z');
    expect(activityMock).toHaveBeenCalledWith(dbMock, expect.objectContaining({ actorUserId: 'staff-1', action: 'manual_score.created' }));
  });
});

describe('DELETE manual score', () => {
  it('requires clients:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    expect((await DELETE(del(), itemCtx)).status).toBe(403);
    expect(dbMock.delete).not.toHaveBeenCalled();
  });

  it('404s when the entry is not this client\'s (IDOR)', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    expect((await DELETE(del(), itemCtx)).status).toBe(404);
    expect(dbMock.delete).not.toHaveBeenCalled();
  });

  it('409 NOT_MANUAL for imported history', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'e1', source: 'credit_report' }]));
    const response = await DELETE(del(), itemCtx);
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('NOT_MANUAL');
    expect(dbMock.delete).not.toHaveBeenCalled();
  });

  it('deletes a manual entry and audits it', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'e1', source: 'manual_entry' }]));
    const deleteChain = queryChain([]);
    dbMock.delete.mockReturnValueOnce(deleteChain);
    expect((await DELETE(del(), itemCtx)).status).toBe(200);
    const where = new PgDialect().sqlToQuery(deleteChain.where.mock.calls[0][0]);
    expect(where.params).toEqual(expect.arrayContaining(['e1', 'client-1', 'manual_entry']));
    expect(where.sql).toContain('"source"');
    expect(dbMock.delete).toHaveBeenCalledTimes(1);
    expect(activityMock).toHaveBeenCalledWith(dbMock, expect.objectContaining({ actorUserId: 'staff-1', action: 'manual_score.deleted' }));
  });
});
