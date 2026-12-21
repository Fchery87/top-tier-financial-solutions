import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const createMock = vi.hoisted(() => vi.fn());
const updateMock = vi.hoisted(() => vi.fn());

class DuplicateCreditorAddressError extends Error {
  readonly code = 'CREDITOR_ADDRESS_DUPLICATE';
}

vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/db/client', () => ({ db: {} }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: vi.fn() }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));
vi.mock('@/lib/creditor-address-store', () => ({
  DuplicateCreditorAddressError,
  createCreditorAddress: createMock,
  updateCreditorAddress: updateMock,
  listCreditorAddresses: vi.fn(),
}));

const BODY = { normalizedName: 'Midland Funding', entityType: 'collector', street: '350 Camino De La Reina', city: 'San Diego', state: 'CA', zip: '92108', notes: null };
const json = (method: string, body: unknown) => new NextRequest('http://localhost/api/workspace/creditor-addresses', { method, body: JSON.stringify(body) });

describe('creditor address routes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'admin-1' });
  });

  it('answers 409, not 500, for a duplicate name and entity type on create', async () => {
    createMock.mockRejectedValue(new DuplicateCreditorAddressError('duplicate'));
    const { POST } = await import('@/app/api/workspace/creditor-addresses/route');

    const response = await POST(json('POST', BODY));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'CREDITOR_ADDRESS_DUPLICATE' });
  });

  it('answers 409 for a duplicate on update', async () => {
    updateMock.mockRejectedValue(new DuplicateCreditorAddressError('duplicate'));
    const { PUT } = await import('@/app/api/workspace/creditor-addresses/[id]/route');

    const response = await PUT(json('PUT', BODY), { params: Promise.resolve({ id: 'addr-1' }) });

    expect(response.status).toBe(409);
  });

  it('still answers 500 for other failures and 400 for an invalid ZIP', async () => {
    createMock.mockRejectedValue(new Error('boom'));
    const { POST } = await import('@/app/api/workspace/creditor-addresses/route');

    expect((await POST(json('POST', BODY))).status).toBe(500);
    expect((await POST(json('POST', { ...BODY, zip: '123' }))).status).toBe(400);
  });
});
