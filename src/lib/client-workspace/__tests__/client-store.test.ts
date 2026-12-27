// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const txMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn() }));
const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
const activityMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: activityMock }));
// "Encryption" here is a reversible tag, so the test can tell ciphertext from plaintext.
vi.mock('@/lib/db-encryption', () => ({ readOptionalText: (value: string | null) => ({ value, unreadable: false }),
  DECRYPTION_FAILED: '[decryption-failed]',
  encryptClientData: (data: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(data).map(([key, value]) => [key, typeof value === 'string' ? `enc:${value}` : value])),
  decryptClientData: (data: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(data).map(([key, value]) => [key, typeof value === 'string' ? value.replace(/^enc:/, '') : value])),
}));

import { convertLead, listClients, SEARCH_SCAN_LIMIT, setClientArchived } from '@/lib/client-workspace/client-store';

const now = new Date('2026-12-14T12:00:00.000Z');
const lead = { id: 'lead-1', firstName: ' Ada ', lastName: 'Lovelace', email: 'ada@example.com', phoneNumber: '555 123 4567', message: 'Hi', status: 'qualified' };

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.transaction.mockImplementation(async (fn: (tx: typeof txMock) => unknown) => fn(txMock));
});

describe('convertLead', () => {
  it('creates the encrypted client, opens the engagement at Lead and marks the lead converted, in one transaction', async () => {
    txMock.select.mockReturnValueOnce(queryChain([lead])).mockReturnValueOnce(queryChain([]));
    const inserted: Array<Record<string, unknown>> = [];
    txMock.insert.mockImplementation(() => {
      const chain = queryChain([{ id: inserted.length === 0 ? 'client-1' : 'eng-1' }]);
      chain.values.mockImplementation((values: Record<string, unknown>) => { inserted.push(values); return chain; });
      return chain;
    });
    const leadUpdate = queryChain(undefined);
    txMock.update.mockReturnValue(leadUpdate);

    const outcome = await convertLead({ leadId: 'lead-1', serviceType: 'credit_audit', now });

    expect(outcome).toMatchObject({ result: 'converted', clientId: 'client-1', engagementId: 'eng-1', firstName: 'Ada' });
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
    expect(inserted[0]).toMatchObject({ firstName: 'enc:Ada', lastName: 'enc:Lovelace', phone: 'enc:555 123 4567', leadId: 'lead-1', email: 'ada@example.com' });
    expect(inserted[1]).toMatchObject({ clientId: 'client-1', serviceType: 'credit_audit', lifecycleStage: 'lead', status: 'active' });
    expect(leadUpdate.set).toHaveBeenCalledWith({ status: 'converted', updatedAt: now });
  });

  it('refuses a converted lead, or one that already has a client, without writing', async () => {
    txMock.select.mockReturnValueOnce(queryChain([{ ...lead, status: 'converted' }])).mockReturnValueOnce(queryChain([]));
    expect(await convertLead({ leadId: 'lead-1', serviceType: 'credit_audit', now })).toEqual({ result: 'already_converted', clientId: null });
    txMock.select.mockReturnValueOnce(queryChain([lead])).mockReturnValueOnce(queryChain([{ id: 'client-7' }]));
    expect(await convertLead({ leadId: 'lead-1', serviceType: 'credit_audit', now })).toEqual({ result: 'already_converted', clientId: 'client-7' });
    expect(txMock.insert).not.toHaveBeenCalled();
    expect(txMock.update).not.toHaveBeenCalled();
  });

  it('locks the lead row', async () => {
    const leadQuery = queryChain([]);
    txMock.select.mockReturnValueOnce(leadQuery);
    expect(await convertLead({ leadId: 'missing', serviceType: 'credit_audit', now })).toEqual({ result: 'not_found' });
    expect(leadQuery.for).toHaveBeenCalledWith('update');
  });
});

describe('listClients search', () => {
  const row = (id: string, first: string, last: string, email: string, phone: string | null) => ({
    id, userId: null, leadId: null, firstName: `enc:${first}`, lastName: `enc:${last}`, email, phone: phone ? `enc:${phone}` : null,
    streetAddress: null, city: null, state: null, zipCode: null, status: 'active', notes: null, archivedAt: null,
    convertedAt: null, createdAt: now, updatedAt: now, userName: null,
  });
  const base = { status: null, includeArchived: false, archivedOnly: false, sortBy: 'created_at' as const, sortOrder: 'desc' as const, limit: 10, offset: 0 };

  it('matches decrypted names, email and phone digits and sorts by decrypted display name', async () => {
    dbMock.select.mockReturnValue(queryChain([
      row('1', 'Zoe', 'Adams', 'zoe@example.com', '(305) 555-0101'),
      row('2', 'adam', 'Young', 'ay@example.com', null),
      row('3', 'Bea', 'Cole', 'bea@adamsmith.io', null),
      row('4', 'Carl', 'Diaz', 'carl@example.com', '305-555-0199'),
    ]));

    const byName = await listClients({ ...base, search: 'ADAM' });
    expect(byName.items.map((item) => item.id)).toEqual(['2', '3', '1']);
    expect(byName.items[0].firstName).toBe('adam');
    expect(byName.total).toBe(3);

    const byPhone = await listClients({ ...base, search: '305 555' });
    expect(byPhone.items.map((item) => item.id)).toEqual(['4', '1']);
  });

  it('honours sort_order=desc for a name sort, with or without a search', async () => {
    dbMock.select.mockReturnValue(queryChain([
      row('1', 'Zoe', 'Adams', 'zoe@example.com', null),
      row('2', 'Adam', 'Young', 'ay@example.com', null),
      row('3', 'Ada', 'Cole', 'ac@example.com', null),
    ]));
    const asc = await listClients({ ...base, sortBy: 'name', sortOrder: 'asc', search: 'ad' });
    const desc = await listClients({ ...base, sortBy: 'name', sortOrder: 'desc', search: 'ad' });
    expect(desc.items.map((item) => item.id)).toEqual([...asc.items.map((item) => item.id)].reverse());
    // The default sort (created_at) with a search stays A to Z.
    expect((await listClients({ ...base, search: 'ad' })).items.map((item) => item.id)).toEqual(asc.items.map((item) => item.id));
  });

  it('pages the matches and reports when the bounded scan was capped', async () => {
    const many = Array.from({ length: SEARCH_SCAN_LIMIT + 1 }, (_, index) => row(String(index).padStart(5, '0'), 'Ann', `L${index}`, `a${index}@x.io`, null));
    const query = queryChain(many);
    dbMock.select.mockReturnValue(query);
    const result = await listClients({ ...base, search: 'ann', limit: 5, offset: 5 });
    expect(query.limit).toHaveBeenCalledWith(SEARCH_SCAN_LIMIT + 1);
    expect(result.searchTruncated).toBe(true);
    expect(result.total).toBe(SEARCH_SCAN_LIMIT);
    expect(result.items).toHaveLength(5);
  });
});

describe('setClientArchived', () => {
  it('sets archived_at (never deletes) and audits in the same transaction', async () => {
    const update = queryChain([{ id: 'c1' }]);
    txMock.update.mockReturnValue(update);
    expect(await setClientArchived({ clientId: 'c1', archived: true, actorUserId: 'staff-1', now })).toEqual({ result: 'archived' });
    expect(update.set).toHaveBeenCalledWith({ archivedAt: now, updatedAt: now });
    expect(activityMock).toHaveBeenCalledWith(txMock, expect.objectContaining({ action: 'client_record.archived', subjectId: 'c1' }));
  });

  it('restores by clearing archived_at, and reports a missing client without auditing', async () => {
    const update = queryChain([{ id: 'c1' }]);
    txMock.update.mockReturnValue(update);
    await setClientArchived({ clientId: 'c1', archived: false, actorUserId: 'staff-1', now });
    expect(update.set).toHaveBeenCalledWith({ archivedAt: null, updatedAt: now });
    activityMock.mockClear();
    txMock.update.mockReturnValue(queryChain([]));
    expect(await setClientArchived({ clientId: 'gone', archived: true, actorUserId: 'staff-1', now })).toEqual({ result: 'not_found' });
    expect(activityMock).not.toHaveBeenCalled();
  });
});
