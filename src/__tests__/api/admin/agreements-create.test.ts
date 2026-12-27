import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
const attachMock = vi.hoisted(() => vi.fn());
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const decryptClientDataMock = vi.hoisted(() => vi.fn());
const requestHooksMock = vi.hoisted(() => ({ onAgreementSent: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock('@/lib/client-fee-terms-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/client-fee-terms-store')>()),
  attachTermsToAgreement: attachMock,
}));
vi.mock('@/lib/client-requests/hooks', () => requestHooksMock);
vi.mock('@/lib/db-encryption', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db-encryption')>()),
  decryptClientData: decryptClientDataMock,
}));

const template = {
  id: 'template-1',
  version: '2.0',
  content: '<p>{{client_name}} / {{client_email}}</p><div>{{service_package}}</div><p>{{client_signature}}</p>',
  requiredDisclosures: JSON.stringify(['fee_disclosure']),
};
const encryptedClient = { id: 'client-1', firstName: 'enc:first', lastName: 'enc:last', email: 'jo@example.com', phone: 'enc:phone' };

function request(extra: Record<string, unknown> = {}) {
  return new NextRequest('http://localhost/api/workspace/agreements', {
    method: 'POST',
    body: JSON.stringify({ type: 'agreement', clientId: 'client-1', templateId: 'template-1', ...extra }),
  });
}

describe('POST /api/workspace/agreements (send to client)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
    dbMock.select
      .mockReturnValueOnce(queryChain([template]))
      .mockReturnValueOnce(queryChain([encryptedClient]));
    decryptClientDataMock.mockReturnValue({ ...encryptedClient, firstName: 'Jo', lastName: "O'Neil", phone: '555-0100' });
  });

  it('requires the engagement the agreement covers, with no legacy fee plan fallback', async () => {
    const { POST } = await import('@/app/api/workspace/agreements/route');

    const response = await POST(request());

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'ENGAGEMENT_REQUIRED' });
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(attachMock).not.toHaveBeenCalled();
  });

  it('refuses an engagement that belongs to another client', async () => {
    const { POST } = await import('@/app/api/workspace/agreements/route');
    dbMock.select.mockReturnValueOnce(queryChain([]));

    const response = await POST(request({ serviceEngagementId: 'eng-other' }));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ code: 'ENGAGEMENT_NOT_FOUND' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('refuses to render an agreement when client PII cannot be decrypted', async () => {
    const { POST } = await import('@/app/api/workspace/agreements/route');
    dbMock.select.mockReturnValueOnce(queryChain([{ serviceType: 'credit_restoration' }]));
    decryptClientDataMock.mockReturnValue({ ...encryptedClient, firstName: '[decryption-failed]', lastName: 'Neil', phone: null });

    const response = await POST(request({ serviceEngagementId: 'eng-1' }));

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: 'CLIENT_PII_UNREADABLE' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('refuses with 409 FEE_TERMS_REQUIRED when the engagement has no client_fee_terms', async () => {
    const { POST } = await import('@/app/api/workspace/agreements/route');
    dbMock.select.mockReturnValueOnce(queryChain([{ serviceType: 'credit_restoration' }]));
    attachMock.mockResolvedValue(null);
    dbMock.insert.mockReturnValue(queryChain(undefined));

    const response = await POST(request({ serviceEngagementId: 'eng-1' }));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Set this client's fee terms before sending the agreement",
      code: 'FEE_TERMS_REQUIRED',
    });
    expect(requestHooksMock.onAgreementSent).not.toHaveBeenCalled();
  });

  it('populates the agreement from the engagement client_fee_terms: escaped client details and the per-item price table', async () => {
    const { POST } = await import('@/app/api/workspace/agreements/route');
    dbMock.select.mockReturnValueOnce(queryChain([{ serviceType: 'credit_restoration' }]));
    attachMock.mockResolvedValue({ deletion: { collection: 15000, other: 10000 } });
    const agreementInsert = queryChain(undefined);
    dbMock.insert.mockReturnValueOnce(agreementInsert).mockReturnValue(queryChain(undefined));
    const agreementUpdate = queryChain(undefined);
    dbMock.update.mockReturnValueOnce(agreementUpdate);

    const response = await POST(request({ serviceEngagementId: 'eng-1' }));

    expect(response.status).toBe(200);
    expect(decryptClientDataMock).toHaveBeenCalledWith(encryptedClient);
    expect(agreementInsert.values).toHaveBeenCalledWith(expect.objectContaining({ status: 'pending', clientId: 'client-1' }));
    expect(attachMock).toHaveBeenCalledWith(dbMock, expect.objectContaining({ engagementId: 'eng-1' }));
    // After commit, a sign_agreement request is opened on the engagement the agreement covers.
    expect(requestHooksMock.onAgreementSent).toHaveBeenCalledWith('client-1', 'eng-1', expect.any(Date));
    const { readAgreementContent, readAgreementField } = await import('@/lib/db-encryption');
    const { isCiphertextValue } = await import('@/lib/encryption');
    const set = agreementUpdate.set.mock.calls[0][0] as { content: string; feeTermsSnapshot: string };
    expect(isCiphertextValue(set.content)).toBe(true);
    expect(isCiphertextValue(set.feeTermsSnapshot)).toBe(true);
    const plainContent = readAgreementContent(set.content).value!;
    const plainSnapshot = readAgreementField(set.feeTermsSnapshot).value!;
    expect(plainSnapshot).toBe('Pay-per-deletion fees, charged only after each deletion is verified:\nCollection deletion, per bureau: $150.00\nAny other item deletion, per bureau: $100.00');
    expect(plainContent).toContain('<p>Jo O&#39;Neil / jo@example.com</p>');
    expect(plainContent).toContain('<table');
    expect(plainContent).not.toContain('{{service_package}}');
    expect(plainContent).not.toContain('enc:');
  });

  it('uses the item terms of a credit audit engagement too', async () => {
    const { POST } = await import('@/app/api/workspace/agreements/route');
    dbMock.select.mockReturnValueOnce(queryChain([{ serviceType: 'credit_audit' }]));
    attachMock.mockResolvedValue(null);
    dbMock.insert.mockReturnValue(queryChain(undefined));

    const response = await POST(request({ serviceEngagementId: 'eng-1' }));

    expect(response.status).toBe(409);
    expect(attachMock).toHaveBeenCalledWith(dbMock, expect.objectContaining({ engagementId: 'eng-1' }));
  });

  it('refuses with 409 FEE_TERMS_LOCKED_TO_OTHER_AGREEMENT when the current terms are locked', async () => {
    const { FeeTermsLockedError } = await import('@/lib/client-fee-terms-store');
    const { POST } = await import('@/app/api/workspace/agreements/route');
    dbMock.select.mockReturnValueOnce(queryChain([{ serviceType: 'credit_restoration' }]));
    attachMock.mockRejectedValue(new FeeTermsLockedError());
    dbMock.insert.mockReturnValue(queryChain(undefined));

    const response = await POST(request({ serviceEngagementId: 'eng-1' }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'FEE_TERMS_LOCKED_TO_OTHER_AGREEMENT' });
    expect(requestHooksMock.onAgreementSent).not.toHaveBeenCalled();
  });

  it('rejects a payload with non-string ids before any lookup', async () => {
    const { POST } = await import('@/app/api/workspace/agreements/route');

    const response = await POST(request({ clientId: 42, serviceEngagementId: 'eng-1' }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid request payload' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });
});
