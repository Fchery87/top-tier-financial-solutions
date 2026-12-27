import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { clientSecondaryBureauFreezes, clients } from '@/db/schema';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn() }));
const rowsByTable = vi.hoisted(() => new Map<unknown, unknown[]>());
const upsert = vi.hoisted(() => ({ values: vi.fn(), set: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));

const EXISTING = {
  id: 'f-1', clientId: 'client-1', bureau: 'lexisnexis', freezeStatus: 'active', optOutRequested: true,
  requestedAt: new Date('2026-01-01T00:00:00.000Z'), confirmedAt: new Date('2026-01-05T00:00:00.000Z'),
  notes: 'Confirmed by phone', createdAt: new Date('2026-01-01T00:00:00.000Z'), updatedAt: new Date('2026-01-05T00:00:00.000Z'),
};

function post(body: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/workspace/clients/client-1/secondary-bureau-freezes', { method: 'POST', body: JSON.stringify(body) });
}

describe('POST /api/workspace/clients/[id]/secondary-bureau-freezes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'admin-1' });
    rowsByTable.clear();
    rowsByTable.set(clients, [{ id: 'client-1' }]);
    rowsByTable.set(clientSecondaryBureauFreezes, [EXISTING]);
    dbMock.select.mockImplementation(() => ({ from: (table: unknown) => queryChain(rowsByTable.get(table) ?? []) }));
    upsert.values.mockImplementation(() => ({
      onConflictDoUpdate: (config: { set: unknown }) => {
        upsert.set(config.set);
        return { returning: async () => [EXISTING] };
      },
    }));
    dbMock.insert.mockReturnValue({ values: upsert.values });
  });

  async function save(body: Record<string, unknown>) {
    const { POST } = await import('@/app/api/workspace/clients/[id]/secondary-bureau-freezes/route');
    const response = await POST(post(body), { params: Promise.resolve({ id: 'client-1' }) });
    expect(response.status).toBe(201);
    return upsert.set.mock.calls[0][0] as Record<string, unknown>;
  }

  it('does not clear opt-out, status or notes the request did not provide', async () => {
    const set = await save({ bureau: 'lexisnexis', freeze_status: 'lifted' });

    expect(set).toHaveProperty('freezeStatus', 'lifted');
    expect(set).not.toHaveProperty('optOutRequested');
    expect(set).not.toHaveProperty('notes');
  });

  it('updates only the opt-out when only it is provided', async () => {
    const set = await save({ bureau: 'lexisnexis', opt_out_requested: false });

    expect(set).toHaveProperty('optOutRequested', false);
    expect(set).not.toHaveProperty('freezeStatus');
    expect(set).not.toHaveProperty('confirmedAt');
    expect(set).not.toHaveProperty('notes');
  });

  it('sets notes only when provided, including clearing them with null', async () => {
    expect(await save({ bureau: 'lexisnexis', notes: null })).toHaveProperty('notes', null);
  });

  it('reports a saved note that cannot be read instead of showing it as empty', async () => {
    const { encrypt } = await import('@/lib/encryption');
    const envelope = encrypt('Confirmed by phone')!;
    const at = envelope.length - 6;
    const broken = envelope.slice(0, at) + (envelope[at] === '0' ? '1' : '0') + envelope.slice(at + 1);
    rowsByTable.set(clientSecondaryBureauFreezes, [{ ...EXISTING, notes: broken }, { ...EXISTING, bureau: 'ars', notes: null }, { ...EXISTING, bureau: 'ews', notes: envelope }]);
    dbMock.select.mockImplementation(() => ({ from: (table: unknown) => queryChain(rowsByTable.get(table) ?? []) }));
    const { GET } = await import('@/app/api/workspace/clients/[id]/secondary-bureau-freezes/route');
    const response = await GET(post({}), { params: Promise.resolve({ id: 'client-1' }) });
    const { freezes } = await response.json();
    expect(freezes.map((f: { notes: string | null; notes_unreadable: boolean }) => [f.notes, f.notes_unreadable]))
      .toEqual([[null, true], [null, false], ['Confirmed by phone', false]]);
  });

  it('keeps the requested date when a requested freeze becomes active', async () => {
    rowsByTable.set(clientSecondaryBureauFreezes, [{ ...EXISTING, optOutRequested: false }]);
    const set = await save({ bureau: 'lexisnexis', freeze_status: 'active' });
    expect(set.requestedAt).toEqual(EXISTING.requestedAt);
  });

  it('never changes the freeze status for an opt-out, on a new row too', async () => {
    rowsByTable.set(clientSecondaryBureauFreezes, []);
    await save({ bureau: 'ars', opt_out_requested: true });
    expect(upsert.values.mock.calls[0][0]).toMatchObject({ freezeStatus: 'not_requested', optOutRequested: true });
    expect(upsert.values.mock.calls[0][0].requestedAt).toBeInstanceOf(Date);
  });

  it.each(['lifted', 'declined', 'not_requested'])('dates a freeze requested again after %s', async (freezeStatus) => {
    rowsByTable.set(clientSecondaryBureauFreezes, [{ ...EXISTING, freezeStatus, optOutRequested: false }]);
    const set = await save({ bureau: 'lexisnexis', freeze_status: 'requested' });
    expect((set.requestedAt as Date).getTime()).toBeGreaterThan(EXISTING.requestedAt.getTime());
  });

  it.each([
    ['a freeze recorded as active over an opt-out', { freezeStatus: 'not_requested', optOutRequested: true }, { freeze_status: 'active' }],
    ['a freeze cleared while the opt-out stays', { freezeStatus: 'requested', optOutRequested: true }, { freeze_status: 'not_requested' }],
  ])('keeps no date it cannot attribute: %s', async (_name, before, change) => {
    rowsByTable.set(clientSecondaryBureauFreezes, [{ ...EXISTING, ...before }]);
    expect((await save({ bureau: 'lexisnexis', ...change })).requestedAt).toBeNull();
  });

  it('keeps the freeze date when an opt-out is added', async () => {
    rowsByTable.set(clientSecondaryBureauFreezes, [{ ...EXISTING, freezeStatus: 'lifted', optOutRequested: false }]);
    expect((await save({ bureau: 'lexisnexis', opt_out_requested: true })).requestedAt).toEqual(EXISTING.requestedAt);
  });

  it('refuses a save based on an older version', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/secondary-bureau-freezes/route');
    for (const expected_updated_at of ['2026-01-02T00:00:00.000Z', null]) {
      const response = await POST(post({ bureau: 'lexisnexis', notes: 'mine', expected_updated_at }), { params: Promise.resolve({ id: 'client-1' }) });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'STALE_VERSION' });
    }
    expect(dbMock.insert).not.toHaveBeenCalled();
    await save({ bureau: 'lexisnexis', notes: 'mine', expected_updated_at: EXISTING.updatedAt.toISOString() });
  });

  it('clears the requested date only when nothing is requested', async () => {
    const set = await save({ bureau: 'lexisnexis', freeze_status: 'not_requested', opt_out_requested: false });
    expect(set.requestedAt).toBeNull();
  });
});
