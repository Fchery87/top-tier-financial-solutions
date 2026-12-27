import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { AGREEMENT_INITIAL_FIELDS, NY_SERVICE_AGREEMENT_TEMPLATE } from '@/lib/service-agreement-template';
import { formatCancellationDeadline } from '@/lib/client-agreements/business-days';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const attachMock = vi.hoisted(() => vi.fn());
const lockMock = vi.hoisted(() => vi.fn());
const decryptClientDataMock = vi.hoisted(() => vi.fn());
const companyDetailsMock = vi.hoisted(() => ({ getCompanyDetails: vi.fn() }));
const effectiveItemsMock = vi.hoisted(() => ({ loadEffectiveNegativeItemsWithAccounts: vi.fn() }));
const getSessionMock = vi.hoisted(() => vi.fn());
const portalClientMock = vi.hoisted(() => ({ findPortalClientId: vi.fn() }));
const requestHooksMock = vi.hoisted(() => ({
  onAgreementSent: vi.fn(),
  onAgreementSigned: vi.fn(),
  onAgreementExpired: vi.fn(),
}));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: getSessionMock } } }));
vi.mock('@/lib/portal/client', () => portalClientMock);
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers({ 'user-agent': 'vitest', 'x-forwarded-for': '203.0.113.5' })) }));
vi.mock('@/lib/client-fee-terms-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/client-fee-terms-store')>()),
  attachTermsToAgreement: attachMock,
  lockTermsForAgreement: lockMock,
}));
vi.mock('@/lib/client-requests/hooks', () => requestHooksMock);
vi.mock('@/lib/company-details', () => companyDetailsMock);
vi.mock('@/lib/report-view/effective-items', () => effectiveItemsMock);
vi.mock('@/lib/db-encryption', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db-encryption')>()),
  decryptClientData: decryptClientDataMock,
}));
vi.mock('@/lib/client-display-identity', () => ({
  decryptClientName: () => ({ firstName: 'Jane', lastName: 'Doe', fullName: 'Jane Doe' }),
}));

const allInitials = Object.fromEntries(AGREEMENT_INITIAL_FIELDS.map((field) => [field, 'JD']));

describe('built-in agreement send -> sign end-to-end', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
    getSessionMock.mockResolvedValue({ user: { id: 'portal-user-1' } });
    portalClientMock.findPortalClientId.mockResolvedValue('client-1');
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
    attachMock.mockResolvedValue({ deletion: { collection: 15000, other: 10000 } });
    lockMock.mockResolvedValue({ result: 'locked' });
  });

  it('sends the real built-in template and signs it through both routes with zero {{ remaining', async () => {
    const templateRow = {
      id: 'tpl-ny',
      version: '1.0',
      content: NY_SERVICE_AGREEMENT_TEMPLATE,
      requiredDisclosures: JSON.stringify(['right_to_cancel', 'fee_disclosure']),
    };
    const clientRow = {
      id: 'client-1',
      firstName: 'enc:Jane',
      lastName: 'enc:Doe',
      email: 'jane@example.com',
      phone: null,
      streetAddress: 'enc:42 Broadway',
      city: 'enc:New York',
      state: 'enc:NY',
      zipCode: 'enc:10004',
    };
    decryptClientDataMock.mockReturnValue({
      ...clientRow,
      firstName: 'Jane',
      lastName: 'Doe',
      phone: null,
      streetAddress: '42 Broadway',
      city: 'New York',
      state: 'NY',
      zipCode: '10004',
    });
    companyDetailsMock.getCompanyDetails.mockResolvedValue({
      address: '100 Wall Street\nSuite 900\nNew York, NY 10005',
      phone: '(212) 555-0144',
    });
    effectiveItemsMock.loadEffectiveNegativeItemsWithAccounts.mockResolvedValue([
      {
        id: 'neg-1',
        creditorName: 'Capital One Corrected',
        itemType: 'charge_off',
        onTransunion: true,
        onExperian: true,
        onEquifax: false,
        bureau: null,
        account: { accountNumber: '****4321', bureau: 'transunion' },
      },
      {
        id: 'neg-2',
        creditorName: 'Midland Funding',
        itemType: 'collection',
        onTransunion: false,
        onExperian: false,
        onEquifax: true,
        bureau: null,
        account: null,
      },
    ]);

    dbMock.select
      .mockReturnValueOnce(queryChain([templateRow]))
      .mockReturnValueOnce(queryChain([clientRow]))
      .mockReturnValueOnce(queryChain([{ serviceType: 'credit_restoration' }]));
    const sendInsert = queryChain(undefined);
    const sendUpdate = queryChain(undefined);
    dbMock.insert.mockReturnValueOnce(sendInsert).mockReturnValue(queryChain(undefined));
    dbMock.update.mockReturnValueOnce(sendUpdate);

    const { POST: sendAgreement } = await import('@/app/api/workspace/agreements/route');
    const sendRes = await sendAgreement(new NextRequest('http://localhost/api/workspace/agreements', {
      method: 'POST',
      body: JSON.stringify({
        type: 'agreement',
        clientId: 'client-1',
        templateId: 'tpl-ny',
        serviceEngagementId: 'eng-1',
      }),
    }));

    expect(sendRes.status).toBe(200);
    const { readAgreementContent } = await import('@/lib/db-encryption');
    const { isCiphertextValue } = await import('@/lib/encryption');
    const sendBody = (await sendRes.json()) as { id: string };
    const sentStoredContent = (sendUpdate.set.mock.calls[0][0] as { content: string }).content;
    expect(isCiphertextValue(sentStoredContent)).toBe(true);
    const sentContent = readAgreementContent(sentStoredContent).value!;

    // Built-in template must not ask for DOB or SSN
    expect(NY_SERVICE_AGREEMENT_TEMPLATE).not.toContain('client_dob');
    expect(NY_SERVICE_AGREEMENT_TEMPLATE).not.toContain('client_ssn_last4');

    // Sending fills company, client, agreement number, adverse items, fee terms, and "Not provided" phone
    const expectedAgreementNumber = `AG-${sendBody.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toUpperCase()}`;
    expect(sentContent).toContain('100 Wall Street<br/>Suite 900<br/>New York, NY 10005');
    expect(sentContent).toContain('(212) 555-0144');
    expect(sentContent).toContain('42 Broadway, New York, NY 10004');
    expect(sentContent).toContain('Not provided');
    expect(sentContent).toContain(expectedAgreementNumber);
    expect(sentContent).toContain('Capital One Corrected');
    expect(sentContent).toContain('Charge-off');
    expect(sentContent).toContain('TransUnion, Experian');
    expect(sentContent).toContain('4321');
    expect(sentContent).toContain('Midland Funding');
    expect(sentContent).toContain('Collection');

    // Now sign the exact sent content through the portal route
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jane@example.com', firstName: 'enc:Jane', lastName: 'enc:Doe' }]))
      .mockReturnValueOnce(queryChain([{ id: sendBody.id, clientId: 'client-1', status: 'pending', content: sentStoredContent, expiresAt: null }]))
      .mockReturnValueOnce(queryChain([]));
    const signUpdate = queryChain([{ id: sendBody.id }]);
    dbMock.update.mockReturnValueOnce(signUpdate).mockReturnValue(queryChain(undefined));
    dbMock.insert.mockReturnValue(queryChain(undefined));

    const { POST: signAgreement } = await import('@/app/api/portal/agreement/sign/route');
    const signRes = await signAgreement(new NextRequest('http://localhost/api/portal/agreement/sign', {
      method: 'POST',
      body: JSON.stringify({
        agreementId: sendBody.id,
        signatureType: 'typed',
        signatureData: 'Jane Doe',
        initials: allInitials,
      }),
    }));

    expect(signRes.status).toBe(200);
    const signedUpdateValues = signUpdate.set.mock.calls[0][0] as {
      content: string;
      signedAt: Date;
      cancellationDeadline: Date;
    };
    expect(isCiphertextValue(signedUpdateValues.content)).toBe(true);
    const signedContent = readAgreementContent(signedUpdateValues.content).value!;

    expect(signedContent).not.toContain('{{');
    expect(signedContent).not.toContain('}}');
    expect(signedContent).toContain('100 Wall Street<br/>Suite 900<br/>New York, NY 10005');
    expect(signedContent).toContain('42 Broadway, New York, NY 10004');
    expect(signedContent).toContain(expectedAgreementNumber);
    expect(signedContent).toContain('Capital One Corrected');
    const expectedEasternDate = signedUpdateValues.signedAt.toLocaleDateString('en-US', { timeZone: 'America/New_York' });
    expect(signedContent).toContain(`Date: ${expectedEasternDate}`);
    expect(signedContent).toContain(formatCancellationDeadline(signedUpdateValues.cancellationDeadline));
  });

  it('escapes hostile addresses, creditor names, and {{service_package}} inside values and still signs cleanly', async () => {
    const templateRow = {
      id: 'tpl-ny',
      version: '1.0',
      content: NY_SERVICE_AGREEMENT_TEMPLATE,
      requiredDisclosures: JSON.stringify(['fee_disclosure']),
    };
    const clientRow = {
      id: 'client-1',
      firstName: 'enc:f',
      lastName: 'enc:l',
      email: 'jane@example.com',
      phone: 'enc:p',
      streetAddress: 'enc:s',
      city: 'enc:c',
      state: 'enc:st',
      zipCode: 'enc:z',
    };
    decryptClientDataMock.mockReturnValue({
      ...clientRow,
      firstName: 'Jane {{service_package}}',
      lastName: '<script>alert(1)</script>',
      phone: '(555) 123-4567',
      streetAddress: '<img src=x onerror=alert(1)> {{client_signature}}',
      city: 'Albany & Troy',
      state: 'NY',
      zipCode: '12207',
    });
    companyDetailsMock.getCompanyDetails.mockResolvedValue({
      address: '<b>100 Main St</b>\nSuite "{{unknown_key}}"',
      phone: '(212) 555-0199',
    });
    effectiveItemsMock.loadEffectiveNegativeItemsWithAccounts.mockResolvedValue([
      {
        id: 'neg-1',
        creditorName: '<svg/onload=alert(1)> {{service_package}} Bank',
        itemType: 'collection',
        onTransunion: true,
        onExperian: false,
        onEquifax: false,
        bureau: null,
        account: { accountNumber: 'XXXX9876', bureau: 'transunion' },
      },
    ]);

    dbMock.select
      .mockReturnValueOnce(queryChain([templateRow]))
      .mockReturnValueOnce(queryChain([clientRow]))
      .mockReturnValueOnce(queryChain([{ serviceType: 'credit_restoration' }]));
    const sendUpdate = queryChain(undefined);
    dbMock.insert.mockReturnValue(queryChain(undefined));
    dbMock.update.mockReturnValueOnce(sendUpdate);

    const { POST: sendAgreement } = await import('@/app/api/workspace/agreements/route');
    const sendRes = await sendAgreement(new NextRequest('http://localhost/api/workspace/agreements', {
      method: 'POST',
      body: JSON.stringify({
        type: 'agreement',
        clientId: 'client-1',
        templateId: 'tpl-ny',
        serviceEngagementId: 'eng-1',
      }),
    }));

    expect(sendRes.status).toBe(200);
    const { readAgreementContent } = await import('@/lib/db-encryption');
    const { isCiphertextValue } = await import('@/lib/encryption');
    const sendBody = (await sendRes.json()) as { id: string };
    const sentStoredContent = (sendUpdate.set.mock.calls[0][0] as { content: string }).content;
    expect(isCiphertextValue(sentStoredContent)).toBe(true);
    const sentContent = readAgreementContent(sentStoredContent).value!;

    expect(sentContent).not.toContain('<script>alert(1)</script>');
    expect(sentContent).not.toContain('<img src=x onerror=alert(1)>');
    expect(sentContent).not.toContain('<svg/onload=alert(1)>');
    expect(sentContent).not.toContain('<b>100 Main St</b>');
    expect(sentContent).toContain('&lt;b&gt;100 Main St&lt;/b&gt;<br/>Suite &quot;&#123;&#123;unknown_key&#125;&#125;&quot;');
    expect(sentContent).toContain('&lt;svg/onload=alert(1)&gt; &#123;&#123;service_package&#125;&#125; Bank');

    // Now sign the sent content — neutralized braces in client/company/creditor values must NOT block or expand!
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jane@example.com', firstName: 'a', lastName: 'b' }]))
      .mockReturnValueOnce(queryChain([{ id: sendBody.id, clientId: 'client-1', status: 'pending', content: sentStoredContent, expiresAt: null }]))
      .mockReturnValueOnce(queryChain([]));
    const signUpdate = queryChain([{ id: sendBody.id }]);
    dbMock.update.mockReturnValueOnce(signUpdate).mockReturnValue(queryChain(undefined));

    const { POST: signAgreement } = await import('@/app/api/portal/agreement/sign/route');
    const signRes = await signAgreement(new NextRequest('http://localhost/api/portal/agreement/sign', {
      method: 'POST',
      body: JSON.stringify({
        agreementId: sendBody.id,
        signatureType: 'typed',
        signatureData: 'Jane {{signature_date}} Doe',
        initials: allInitials,
      }),
    }));

    expect(signRes.status).toBe(200);
    const signedStoredContent = (signUpdate.set.mock.calls[0][0] as { content: string }).content;
    expect(isCiphertextValue(signedStoredContent)).toBe(true);
    const signedContent = readAgreementContent(signedStoredContent).value!;
    expect(signedContent).not.toContain('{{');
    expect(signedContent).not.toContain('}}');
    expect(signedContent).toContain('Jane &#123;&#123;signature_date&#125;&#125; Doe');
  });

  it('renders the plain empty-state sentence when the client has no adverse items on file', async () => {
    const templateRow = {
      id: 'tpl-1',
      version: '1.0',
      content: '<div>{{adverse_items_list}}</div><p>{{client_signature}}</p>',
      requiredDisclosures: JSON.stringify(['fee_disclosure']),
    };
    const clientRow = { id: 'client-1', firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com', phone: null };
    decryptClientDataMock.mockReturnValue(clientRow);
    effectiveItemsMock.loadEffectiveNegativeItemsWithAccounts.mockResolvedValue([]);

    dbMock.select
      .mockReturnValueOnce(queryChain([templateRow]))
      .mockReturnValueOnce(queryChain([clientRow]))
      .mockReturnValueOnce(queryChain([{ serviceType: 'credit_restoration' }]));
    const sendUpdate = queryChain(undefined);
    dbMock.insert.mockReturnValue(queryChain(undefined));
    dbMock.update.mockReturnValueOnce(sendUpdate);

    const { POST: sendAgreement } = await import('@/app/api/workspace/agreements/route');
    const sendRes = await sendAgreement(new NextRequest('http://localhost/api/workspace/agreements', {
      method: 'POST',
      body: JSON.stringify({ type: 'agreement', clientId: 'client-1', templateId: 'tpl-1', serviceEngagementId: 'eng-1' }),
    }));

    expect(sendRes.status).toBe(200);
    const { readAgreementContent } = await import('@/lib/db-encryption');
    const { isCiphertextValue } = await import('@/lib/encryption');
    const sentStored = (sendUpdate.set.mock.calls[0][0] as { content: string }).content;
    expect(isCiphertextValue(sentStored)).toBe(true);
    const sentContent = readAgreementContent(sentStored).value!;
    expect(sentContent).toContain('No adverse entries are on file yet. They will be identified from your credit reports.');
  });
});
