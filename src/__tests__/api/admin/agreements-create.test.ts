import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { FeePlan } from '@/lib/billing-facts';
import { adminUser } from '@/__tests__/fixtures/capability';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
const attachMock = vi.hoisted(() => vi.fn());
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const loadFeePlanMock = vi.hoisted(() => vi.fn());
const decryptClientDataMock = vi.hoisted(() => vi.fn());
const requestHooksMock = vi.hoisted(() => ({ onAgreementSent: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock('@/lib/client-fee-terms-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/client-fee-terms-store')>()),
  attachTermsToAgreement: attachMock,
}));
vi.mock('@/lib/billing-facts', () => ({ loadFeePlan: loadFeePlanMock }));
vi.mock('@/lib/client-requests/hooks', () => requestHooksMock);
vi.mock('@/lib/db-encryption', () => ({
  DECRYPTION_FAILED: '[decryption-failed]',
  decryptClientData: decryptClientDataMock,
}));

const template = {
  id: 'template-1',
  version: '2.0',
  content: '<p>{{client_name}} / {{client_email}}</p><div>{{service_package}}</div><p>{{client_signature}}</p>',
  requiredDisclosures: JSON.stringify(['fee_disclosure']),
};
const encryptedClient = { id: 'client-1', firstName: 'enc:first', lastName: 'enc:last', email: 'jo@example.com', phone: 'enc:phone' };
const feePlan: FeePlan = {
  billingProfileId: 'profile-1',
  feeConfigId: 'fee-1',
  name: 'Standard <Plus>',
  feeModel: 'flat_fee',
  amountCents: 50000,
  frequency: 'one_time',
  setupFeeCents: 0,
};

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

  it('refuses with 409 when the client has no fee plan', async () => {
    const { POST } = await import('@/app/api/workspace/agreements/route');
    loadFeePlanMock.mockResolvedValue(null);

    const response = await POST(request());

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Set a fee plan on the client Billing tab before sending an agreement',
      code: 'FEE_PLAN_REQUIRED',
    });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('decrypts the client, substitutes escaped fee terms and stores the same terms as the snapshot', async () => {
    const { POST } = await import('@/app/api/workspace/agreements/route');
    loadFeePlanMock.mockResolvedValue(feePlan);
    dbMock.select.mockReturnValueOnce(queryChain([])); // no active credit audit engagement
    const agreementInsert = queryChain(undefined);
    const disclosureInsert = queryChain(undefined);
    dbMock.insert.mockReturnValueOnce(agreementInsert).mockReturnValueOnce(disclosureInsert);

    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(loadFeePlanMock).toHaveBeenCalledWith('client-1');
    expect(requestHooksMock.onAgreementSent).toHaveBeenCalledWith('client-1', null, expect.any(Date));
    expect(decryptClientDataMock).toHaveBeenCalledWith(encryptedClient);
    const values = agreementInsert.values.mock.calls[0][0] as { content: string; feeTermsSnapshot: string; status: string };
    const expectedTerms = [
      'Service package: Standard <Plus>',
      'Fee model: Flat fee',
      'Fee: $500.00 one time',
      'Setup fee: None',
      'No fee may be collected until the services have been fully performed. You will not be charged any fee until after services are rendered.',
    ].join('\n');
    expect(values.feeTermsSnapshot).toBe(expectedTerms);
    expect(values.status).toBe('pending');
    expect(values.content).toBe(
      '<p>Jo O&#39;Neil / jo@example.com</p><div>'
      + expectedTerms.split('\n').map((line) => `<p style="font-size: 12px; margin: 0 0 6px 0;">${line.replace('<Plus>', '&lt;Plus&gt;')}</p>`).join('')
      + '</div><p>{{client_signature}}</p>',
    );
    expect(values.content).not.toContain('enc:');
    expect(values.content).not.toContain('{{service_package}}');
  });

  it('refuses to render an agreement when client PII cannot be decrypted', async () => {
    const { POST } = await import('@/app/api/workspace/agreements/route');
    loadFeePlanMock.mockResolvedValue(feePlan);
    dbMock.select.mockReturnValueOnce(queryChain([]));
    decryptClientDataMock.mockReturnValue({ ...encryptedClient, firstName: '[decryption-failed]', lastName: 'Neil', phone: null });

    const response = await POST(request());

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: 'CLIENT_PII_UNREADABLE' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  const payPerDelete: FeePlan = { ...feePlan, feeModel: 'pay_per_delete', amountCents: 10000 };

  it('requires an engagement for a pay-per-delete plan', async () => {
    const { POST } = await import('@/app/api/workspace/agreements/route');
    loadFeePlanMock.mockResolvedValue(payPerDelete);

    const response = await POST(request());

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'ENGAGEMENT_REQUIRED' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('uses item terms for a credit audit engagement under another fee model', async () => {
    const { POST } = await import('@/app/api/workspace/agreements/route');
    loadFeePlanMock.mockResolvedValue(feePlan);
    dbMock.select.mockReturnValueOnce(queryChain([{ serviceType: 'credit_audit' }]));
    attachMock.mockResolvedValue(null);
    dbMock.insert.mockReturnValue(queryChain(undefined));
    dbMock.update.mockReturnValue(queryChain(undefined));

    const response = await POST(request({ serviceEngagementId: 'eng-1' }));

    expect(response.status).toBe(409);
    expect(attachMock).toHaveBeenCalled();
  });

  it('refuses with 409 FEE_TERMS_REQUIRED when no terms exist', async () => {
    const { POST } = await import('@/app/api/workspace/agreements/route');
    loadFeePlanMock.mockResolvedValue(payPerDelete);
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

  it('renders the per-item price table into the snapshot and content', async () => {
    const { POST } = await import('@/app/api/workspace/agreements/route');
    loadFeePlanMock.mockResolvedValue(payPerDelete);
    dbMock.select.mockReturnValueOnce(queryChain([{ serviceType: 'credit_restoration' }]));
    attachMock.mockResolvedValue({ deletion: { collection: 15000, other: 10000 } });
    const agreementInsert = queryChain(undefined);
    dbMock.insert.mockReturnValueOnce(agreementInsert).mockReturnValue(queryChain(undefined));
    const agreementUpdate = queryChain(undefined);
    dbMock.update.mockReturnValueOnce(agreementUpdate);

    const response = await POST(request({ serviceEngagementId: 'eng-1' }));

    expect(response.status).toBe(200);
    expect(attachMock).toHaveBeenCalledWith(dbMock, expect.objectContaining({ engagementId: 'eng-1' }));
    // After commit, a sign_agreement request is opened on the engagement the agreement covers.
    expect(requestHooksMock.onAgreementSent).toHaveBeenCalledWith('client-1', 'eng-1', expect.any(Date));
    const set = agreementUpdate.set.mock.calls[0][0] as { content: string; feeTermsSnapshot: string };
    expect(set.feeTermsSnapshot).toBe('Pay-per-deletion fees, charged only after each deletion is verified:\nCollection deletion, per bureau: $150.00\nAny other item deletion, per bureau: $100.00');
    expect(set.content).toContain('<table');
    expect(set.content).not.toContain('{{service_package}}');
  });

  it('requires an engagement when a non-pay-per-delete client has an active credit audit engagement', async () => {
    const { POST } = await import('@/app/api/workspace/agreements/route');
    loadFeePlanMock.mockResolvedValue(feePlan);
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'audit-1' }]));

    const response = await POST(request());

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'ENGAGEMENT_REQUIRED' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });
});
