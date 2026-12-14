import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const recordSensitiveReadMock = vi.hoisted(() => vi.fn());
const createInvoiceMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
const headersMock = vi.hoisted(() => vi.fn());
vi.mock('next/headers', () => ({ headers: headersMock }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: recordSensitiveReadMock }));
vi.mock('@/lib/billing-store', () => ({ createInvoice: createInvoiceMock }));

const staff = { id: 'staff-1', email: 'staff@example.com', role: 'staff' };

function post(body: unknown) {
  return new NextRequest('http://localhost/api/workspace/billing', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
}

describe('GET /api/workspace/billing sensitive read audit', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(staff);
  });

  it('records one client_record read per distinct client before responding', async () => {
    const { GET } = await import('@/app/api/workspace/billing/route');
    const row = (id: string, clientId: string | null) => ({ id, client_id: clientId, client_first_name: 'Jo', client_last_name: 'Doe', client_email: 'jo@example.com' });
    dbMock.select
      .mockReturnValueOnce(queryChain([row('i1', 'c1'), row('i2', 'c1'), row('i3', 'c2'), row('i4', null)]))
      .mockReturnValueOnce(queryChain([{ total_invoices: 4 }]));

    const response = await GET(new NextRequest('http://localhost/api/workspace/billing'));

    expect(response.status).toBe(200);
    expect(recordSensitiveReadMock).toHaveBeenCalledTimes(2);
    expect(recordSensitiveReadMock).toHaveBeenCalledWith(dbMock, expect.objectContaining({ kind: 'client_record', clientId: 'c1', actorUserId: 'staff-1' }));
    expect(recordSensitiveReadMock).toHaveBeenCalledWith(dbMock, expect.objectContaining({ kind: 'client_record', clientId: 'c2' }));
  });

  it('fails closed with a generic 500 when the audit cannot be written', async () => {
    const { GET } = await import('@/app/api/workspace/billing/route');
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'i1', client_id: 'c1', client_first_name: 'Jo', client_last_name: 'Doe', client_email: 'jo@example.com' }]));
    recordSensitiveReadMock.mockRejectedValue(new Error('audit down'));

    const response = await GET(new NextRequest('http://localhost/api/workspace/billing'));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to fetch billing data' });
  });
});

describe('POST /api/workspace/billing payload validation', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(staff);
    headersMock.mockResolvedValue(new Headers());
  });

  it('rejects a missing, empty or non-string client or engagement id', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');
    for (const body of [
      { type: 'invoice', serviceEngagementId: 'e1' },
      { type: 'invoice', clientId: '', serviceEngagementId: 'e1' },
      { type: 'invoice', clientId: 'c1', serviceEngagementId: 7 },
      { clientId: 'c1', serviceEngagementId: 'e1', description: 5 },
    ]) {
      const response = await POST(post(body));
      expect(response.status).toBe(400);
    }
    expect(createInvoiceMock).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON and keeps 410 for retired types', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');
    expect((await POST(post('{nope'))).status).toBe(400);
    expect((await POST(post({ type: 'fee_config' }))).status).toBe(410);
  });

  it('accepts an omitted type and answers with a snake_case invoice_number', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');
    createInvoiceMock.mockResolvedValue({ result: 'created', id: 'inv-1', invoiceNumber: 'INV-1', amountCents: 9900 });

    const response = await POST(post({ clientId: 'c1', serviceEngagementId: 'e1', description: '  Audit  ' }));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ id: 'inv-1', invoice_number: 'INV-1', amount: 9900 });
    expect(body).not.toHaveProperty('invoiceNumber');
    expect(createInvoiceMock).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'c1', serviceEngagementId: 'e1', description: 'Audit', dueDate: null }));
  });
});
