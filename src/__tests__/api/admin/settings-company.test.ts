import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser, staffUser } from '@/__tests__/fixtures/capability';

const dbMock = vi.hoisted(() => ({ transaction: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const recordAdminActivityMock = vi.hoisted(() => vi.fn());
const logServerEventMock = vi.hoisted(() => vi.fn());
const companyDetailsMock = vi.hoisted(() => ({
  getCompanyDetails: vi.fn(),
  saveCompanyDetails: vi.fn(),
  isCompanySettingKey: (key: string) => key.trim().toLowerCase().startsWith('company.'),
}));
const settingsServiceMock = vi.hoisted(() => ({
  clearSettingsCache: vi.fn(),
  deleteSetting: vi.fn(),
  getSettingsByCategory: vi.fn(),
  setSetting: vi.fn(),
}));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: recordAdminActivityMock }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: logServerEventMock }));
vi.mock('@/lib/company-details', () => companyDetailsMock);
vi.mock('@/lib/settings-service', () => settingsServiceMock);

function putRequest(body: unknown) {
  return new NextRequest('http://localhost/api/workspace/settings/company', {
    method: 'PUT',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });
}

describe('/api/workspace/settings/company', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => callback({ tx: true }));
  });

  it('GET requires settings:read and allows staff who have it', async () => {
    requireCapabilityMock.mockResolvedValueOnce(null);
    const { GET } = await import('@/app/api/workspace/settings/company/route');

    const denied = await GET(new NextRequest('http://localhost/api/workspace/settings/company'));
    expect(requireCapabilityMock).toHaveBeenCalledWith('settings:read');
    expect(denied.status).toBe(403);

    requireCapabilityMock.mockResolvedValueOnce(staffUser);
    companyDetailsMock.getCompanyDetails.mockResolvedValue({ address: '1 Main St', phone: '(212) 555-0100' });

    const allowed = await GET(new NextRequest('http://localhost/api/workspace/settings/company'));
    expect(allowed.status).toBe(200);
    await expect(allowed.json()).resolves.toEqual({ address: '1 Main St', phone: '(212) 555-0100' });
  });

  it('PUT requires settings:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { PUT } = await import('@/app/api/workspace/settings/company/route');

    const response = await PUT(putRequest({ address: '1 Main St', phone: '(212) 555-0100' }));
    expect(requireCapabilityMock).toHaveBeenCalledWith('settings:write');
    expect(response.status).toBe(403);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('PUT saves trimmed values (preserving address newlines) and audits only field names in one transaction', async () => {
    requireCapabilityMock.mockResolvedValue(adminUser);
    companyDetailsMock.getCompanyDetails.mockResolvedValue({
      address: '100 Main St\nSuite 400\nNew York, NY 10001',
      phone: '(212) 555-0100',
    });
    const { PUT } = await import('@/app/api/workspace/settings/company/route');

    const response = await PUT(putRequest({
      address: '  100 Main St\r\nSuite 400\nNew York, NY 10001  ',
      phone: '  (212) 555-0100  ',
    }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      address: '100 Main St\nSuite 400\nNew York, NY 10001',
      phone: '(212) 555-0100',
    });
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
    const tx = companyDetailsMock.saveCompanyDetails.mock.calls[0][2];
    expect(companyDetailsMock.saveCompanyDetails).toHaveBeenCalledWith(
      { address: '100 Main St\nSuite 400\nNew York, NY 10001', phone: '(212) 555-0100' },
      adminUser.id,
      tx,
    );
    expect(recordAdminActivityMock).toHaveBeenCalledWith(tx, expect.objectContaining({
      actorUserId: adminUser.id,
      action: 'settings.company.updated',
      subjectType: 'settings',
      subjectId: 'company',
      metadata: { changedFields: ['address', 'phone'] },
    }));
    const serializedAudit = JSON.stringify(recordAdminActivityMock.mock.calls[0]);
    expect(serializedAudit).not.toContain('100 Main St');
    expect(serializedAudit).not.toContain('212');
  });

  it('PUT allows blank values to clear company details', async () => {
    requireCapabilityMock.mockResolvedValue(adminUser);
    companyDetailsMock.getCompanyDetails.mockResolvedValue({ address: '', phone: '' });
    const { PUT } = await import('@/app/api/workspace/settings/company/route');

    const response = await PUT(putRequest({ address: '   ', phone: '' }));

    expect(response.status).toBe(200);
    expect(companyDetailsMock.saveCompanyDetails).toHaveBeenCalledWith(
      { address: '', phone: '' },
      adminUser.id,
      expect.anything(),
    );
  });

  it.each([
    ['extra unknown key', { address: '1 Main St', phone: '555-0100', extra: 'nope' }],
    ['non-string address', { address: 123, phone: '555-0100' }],
    ['address too long', { address: 'a'.repeat(501), phone: '555-0100' }],
    ['phone too long', { address: '1 Main St', phone: '1'.repeat(41) }],
    ['NUL control char in address', { address: '1 Main\x00St', phone: '555-0100' }],
    ['ESC control char in address', { address: '1 Main\x1b[31mSt', phone: '555-0100' }],
    ['lone CR in address', { address: '1 Main\rSt', phone: '555-0100' }],
    ['newline in phone', { address: '1 Main St', phone: '555-0100\n555-0101' }],
    ['trailing newline in phone', { address: '1 Main St', phone: '555-0100\n' }],
    ['NUL control char in phone', { address: '1 Main St', phone: '555\x000100' }],
    ['empty payload', {}],
  ])('PUT rejects %s with 400 before opening a transaction', async (_label, payload) => {
    requireCapabilityMock.mockResolvedValue(adminUser);
    const { PUT } = await import('@/app/api/workspace/settings/company/route');

    const response = await PUT(putRequest(payload));

    expect(response.status).toBe(400);
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(companyDetailsMock.saveCompanyDetails).not.toHaveBeenCalled();
  });

  it('returns generic 500 and logs on unexpected error', async () => {
    requireCapabilityMock.mockResolvedValue(adminUser);
    dbMock.transaction.mockRejectedValue(new Error('secret db connection details'));
    const { PUT } = await import('@/app/api/workspace/settings/company/route');

    const response = await PUT(putRequest({ address: '1 Main St', phone: '555-0100' }));
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(JSON.stringify(body)).not.toContain('secret db connection details');
    expect(logServerEventMock).toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }));
  });
});

describe('generic /api/workspace/settings refuses company.* keys', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
  });

  it.each(['company.address', 'company.phone', 'COMPANY.custom'])('refuses %s on PUT, POST and DELETE before any transaction', async (key) => {
    const { PUT, POST, DELETE } = await import('@/app/api/workspace/settings/route');

    const putRes = await PUT(new NextRequest('http://localhost/api/workspace/settings', {
      method: 'PUT',
      body: JSON.stringify({ key, value: '123 Main', type: 'string' }),
    }));
    const postRes = await POST(new NextRequest('http://localhost/api/workspace/settings', {
      method: 'POST',
      body: JSON.stringify({ key, value: '123 Main', type: 'string' }),
    }));
    const delRes = await DELETE(new NextRequest(`http://localhost/api/workspace/settings?key=${encodeURIComponent(key)}`, {
      method: 'DELETE',
    }));

    expect(putRes.status).toBe(400);
    expect(postRes.status).toBe(400);
    expect(delRes.status).toBe(400);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });
});
