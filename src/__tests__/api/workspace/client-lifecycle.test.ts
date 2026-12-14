// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const storeMock = vi.hoisted(() => ({
  createClient: vi.fn(),
  convertLead: vi.fn(),
  listClients: vi.fn(),
  updateClient: vi.fn(),
  setClientArchived: vi.fn(),
}));
const logMock = vi.hoisted(() => vi.fn());
const storeKeys = vi.hoisted(() => ({ moveClientToStageGroup: vi.fn(), loadPipeline: vi.fn() }));

vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/client-workspace/client-store', () => storeMock);
vi.mock('@/lib/client-workspace/pipeline-store', () => storeKeys);
vi.mock('@/lib/client-workspace/loaders', () => ({ loadClientCoreFor: vi.fn(), loadClientCreditDataFor: vi.fn() }));
vi.mock('@/lib/email-service', () => ({ triggerAutomation: vi.fn() }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: logMock }));
vi.mock('@/lib/rate-limit', () => ({ sensitiveLimiter: {} }));
vi.mock('@/lib/rate-limit-middleware', () => ({ rateLimited: () => <T>(handler: T) => handler }));

const staff = { id: 'staff-1', email: 's@example.com', role: 'staff' };
const LEAD_ID = '6f1c2a8e-4b5d-4e7f-9a1b-2c3d4e5f6a7b';
const json = (url: string, method: string, body: unknown) =>
  new NextRequest(`http://localhost${url}`, { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  requireCapabilityMock.mockResolvedValue(staff);
});

describe('POST /api/workspace/leads/[id]/convert', () => {
  const convert = async (body: unknown, id = LEAD_ID) =>
    (await import('@/app/api/workspace/leads/[id]/convert/route')).POST(json(`/api/workspace/leads/${id}/convert`, 'POST', body), ctx(id));

  it('converts the lead into a client with its first engagement and returns where to navigate', async () => {
    storeMock.convertLead.mockResolvedValue({ result: 'converted', clientId: 'client-9', engagementId: 'eng-9', firstName: 'Ada', lastName: 'L', email: 'a@example.com' });
    const response = await convert({ service_type: 'credit_audit' });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ client_id: 'client-9', engagement_id: 'eng-9', lead_id: LEAD_ID, lead_status: 'converted' });
    expect(storeMock.convertLead).toHaveBeenCalledWith(expect.objectContaining({ leadId: LEAD_ID, serviceType: 'credit_audit' }));
  });

  it('returns 409 for a lead that was already converted', async () => {
    storeMock.convertLead.mockResolvedValue({ result: 'already_converted', clientId: 'client-1' });
    const response = await convert({ service_type: 'credit_restoration' });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ client_id: 'client-1' });
  });

  it('returns 404 for an unknown lead and 400 for a bad service type', async () => {
    storeMock.convertLead.mockResolvedValue({ result: 'not_found' });
    expect((await convert({ service_type: 'credit_restoration' })).status).toBe(404);
    expect((await convert({ service_type: 'credit_restoration' }, 'not-a-uuid')).status).toBe(404);
    expect((await convert({ service_type: 'telemarketing' })).status).toBe(400);
    expect((await convert({ service_type: 'credit_audit', extra: 1 })).status).toBe(400);
  });

  it('needs leads:write as well as clients:write', async () => {
    requireCapabilityMock.mockResolvedValue({ ...staff, role: 'user' });
    expect((await convert({ service_type: 'credit_audit' })).status).toBe(403);
    expect(storeMock.convertLead).not.toHaveBeenCalled();
  });

  it('logs a generic error and returns 500 when the transaction fails', async () => {
    storeMock.convertLead.mockRejectedValue(new Error('boom'));
    const response = await convert({ service_type: 'credit_audit' });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to convert lead' });
    expect(logMock).toHaveBeenCalled();
  });
});

describe('POST /api/workspace/clients', () => {
  const create = async (body: unknown) => (await import('@/app/api/workspace/clients/route')).POST(json('/api/workspace/clients', 'POST', body));

  it('accepts a blank DOB (and other blank optional fields) as null and opens the initial engagement atomically', async () => {
    storeMock.createClient.mockResolvedValue({ clientId: 'c1', engagementId: 'e1' });
    const response = await create({
      first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.com',
      date_of_birth: '', phone: '  ', ssn_last_4: '', street_address: '', service_type: 'credit_restoration',
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ id: 'c1', engagement_id: 'e1' });
    expect(storeMock.createClient).toHaveBeenCalledWith(expect.objectContaining({
      dateOfBirth: null, phone: null, ssnLast4: null, streetAddress: null, serviceType: 'credit_restoration',
    }));
  });

  it('creates without an engagement when none is chosen', async () => {
    storeMock.createClient.mockResolvedValue({ clientId: 'c1', engagementId: null });
    const response = await create({ first_name: 'Ada', last_name: 'L', email: 'ada@example.com' });
    expect(response.status).toBe(201);
    expect(storeMock.createClient).toHaveBeenCalledWith(expect.objectContaining({ serviceType: null }));
  });

  it('refuses missing names, a bad email, bad SSN digits, a lead_id (use convert) and unknown fields', async () => {
    for (const body of [
      { last_name: 'L', email: 'a@example.com' },
      { first_name: 'A', last_name: 'L', email: 'nope' },
      { first_name: 'A', last_name: 'L', email: 'a@example.com', ssn_last_4: '12a4' },
      { first_name: 'A', last_name: 'L', email: 'a@example.com', lead_id: LEAD_ID },
      { first_name: 'A', last_name: 'L', email: 'a@example.com', stage: 'active' },
    ]) {
      expect((await create(body)).status).toBe(400);
    }
    expect(storeMock.createClient).not.toHaveBeenCalled();
  });
});

describe('GET /api/workspace/clients search and archive filter', () => {
  const list = async (query: string) => (await import('@/app/api/workspace/clients/route')).GET(new NextRequest(`http://localhost/api/workspace/clients${query}`));

  it('passes the search to the store, hides archived clients by default and returns decrypted rows only', async () => {
    storeMock.listClients.mockResolvedValue({
      items: [{ id: 'c1', userId: null, leadId: null, firstName: 'Ada', lastName: 'L', email: 'a@example.com', phone: '555', streetAddress: null, city: null, state: null, zipCode: null, status: 'active', notes: null, archivedAt: null, convertedAt: null, createdAt: new Date('2026-01-01'), updatedAt: null, userName: null }],
      total: 1,
      searchTruncated: false,
    });
    const response = await list('?search=ada&limit=10');
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(storeMock.listClients).toHaveBeenCalledWith(expect.objectContaining({ search: 'ada', includeArchived: false, archivedOnly: false, limit: 10 }));
    expect(body.items[0]).toMatchObject({ id: 'c1', first_name: 'Ada', archived_at: null });
    expect(body.items[0]).not.toHaveProperty('date_of_birth');
    expect(body.items[0]).not.toHaveProperty('ssn_last_4');
    expect(body.search_truncated).toBe(false);
  });

  it('includes archived clients when asked', async () => {
    storeMock.listClients.mockResolvedValue({ items: [], total: 0, searchTruncated: false });
    await list('?include_archived=true');
    expect(storeMock.listClients).toHaveBeenCalledWith(expect.objectContaining({ includeArchived: true }));
  });
});

describe('GET /api/workspace/clients sort order', () => {
  const sortOrderFor = async (query: string) => {
    storeMock.listClients.mockResolvedValue({ items: [], total: 0, searchTruncated: false });
    await (await import('@/app/api/workspace/clients/route')).GET(new NextRequest(`http://localhost/api/workspace/clients${query}`));
    return storeMock.listClients.mock.calls.at(-1)?.[0].sortOrder;
  };

  it('passes an explicit sort_order, reads names A to Z by default, and keeps newest-first for other sorts', async () => {
    expect(await sortOrderFor('?search=ada&sort_by=name&sort_order=desc')).toBe('desc');
    expect(await sortOrderFor('?search=ada&sort_by=name')).toBe('asc');
    expect(await sortOrderFor('?search=ada')).toBe('desc');
  });
});

describe('PUT /api/workspace/clients/[id]', () => {
  const put = async (body: unknown) => (await import('@/app/api/workspace/clients/[id]/route')).PUT(json('/api/workspace/clients/c1', 'PUT', body), ctx('c1'));

  it('saves address, a cleared DOB, SSN last 4 and the assigned staff member', async () => {
    storeMock.updateClient.mockResolvedValue({ result: 'updated' });
    const response = await put({ street_address: '1 Main', city: 'Miami', state: 'FL', zip_code: '33101', date_of_birth: '', ssn_last_4: '1234', assigned_to: 'staff-2' });
    expect(response.status).toBe(200);
    expect(storeMock.updateClient).toHaveBeenCalledWith('c1', expect.objectContaining({
      streetAddress: '1 Main', city: 'Miami', state: 'FL', zipCode: '33101', dateOfBirth: null, ssnLast4: '1234', assignedTo: 'staff-2',
    }), expect.any(Date));
  });

  it('refuses non-editable fields, and reports a missing client or a non-team assignee', async () => {
    expect((await put({ stage: 'active' })).status).toBe(400);
    expect((await put({ archived_at: null })).status).toBe(400);
    expect((await put({ id: 'other' })).status).toBe(400);
    // Portal linkage and lead origin are not editable here: user_id would re-point a client at another login.
    expect((await put({ user_id: 'other-user' })).status).toBe(400);
    expect((await put({ lead_id: LEAD_ID })).status).toBe(400);
    expect(storeMock.updateClient).not.toHaveBeenCalled();
    storeMock.updateClient.mockResolvedValueOnce({ result: 'not_found' });
    expect((await put({ city: 'X' })).status).toBe(404);
    storeMock.updateClient.mockResolvedValueOnce({ result: 'invalid_assignee' });
    expect((await put({ assigned_to: 'client-user' })).status).toBe(400);
  });
});

describe('archiving /api/workspace/clients/[id]', () => {
  it('DELETE archives instead of deleting', async () => {
    storeMock.setClientArchived.mockResolvedValue({ result: 'archived' });
    const { DELETE } = await import('@/app/api/workspace/clients/[id]/route');
    const response = await DELETE(new NextRequest('http://localhost/api/workspace/clients/c1', { method: 'DELETE' }), ctx('c1'));
    expect(response.status).toBe(200);
    expect(storeMock.setClientArchived).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'c1', archived: true, actorUserId: 'staff-1' }));
  });

  it('PATCH restores an archived client and validates the body', async () => {
    storeMock.setClientArchived.mockResolvedValue({ result: 'restored' });
    const { PATCH } = await import('@/app/api/workspace/clients/[id]/route');
    expect((await PATCH(json('/api/workspace/clients/c1', 'PATCH', { archived: false }), ctx('c1'))).status).toBe(200);
    expect(storeMock.setClientArchived).toHaveBeenCalledWith(expect.objectContaining({ archived: false }));
    expect((await PATCH(json('/api/workspace/clients/c1', 'PATCH', { archived: 'yes' }), ctx('c1'))).status).toBe(400);
    storeMock.setClientArchived.mockResolvedValue({ result: 'not_found' });
    expect((await PATCH(json('/api/workspace/clients/c1', 'PATCH', { archived: true }), ctx('c1'))).status).toBe(404);
  });
});

describe('PATCH /api/workspace/dashboard/pipeline refusals', () => {
  const patch = async () => (await import('@/app/api/workspace/dashboard/pipeline/route')).PATCH(json('/api/workspace/dashboard/pipeline', 'PATCH', { clientId: 'c1', newStage: 'agreement' }));

  it('answers 409 CLIENT_ARCHIVED for an archived client', async () => {
    storeKeys.moveClientToStageGroup.mockResolvedValue({ result: 'client_archived' });
    const response = await patch();
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('CLIENT_ARCHIVED');
  });

  it('answers 409 STAGE_CHANGED when another move won the race', async () => {
    storeKeys.moveClientToStageGroup.mockResolvedValue({ result: 'stage_changed' });
    const response = await patch();
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('STAGE_CHANGED');
  });
});
