import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
const attachMock = vi.hoisted(() => vi.fn());
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const decryptClientDataMock = vi.hoisted(() => vi.fn());
const companyDetailsMock = vi.hoisted(() => ({ getCompanyDetails: vi.fn() }));
const effectiveItemsMock = vi.hoisted(() => ({ loadEffectiveNegativeItemsWithAccounts: vi.fn() }));
const requestHooksMock = vi.hoisted(() => ({ onAgreementSent: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock('@/lib/client-fee-terms-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/client-fee-terms-store')>()),
  attachTermsToAgreement: attachMock,
}));
vi.mock('@/lib/client-requests/hooks', () => requestHooksMock);
vi.mock('@/lib/company-details', () => companyDetailsMock);
vi.mock('@/lib/report-view/effective-items', () => effectiveItemsMock);
vi.mock('@/lib/db-encryption', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db-encryption')>()),
  decryptClientData: decryptClientDataMock,
}));

type MockClient = {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string | null;
  streetAddress: string | null;
  city: string | null;
  state: string | null;
  zipCode: string | null;
};

const baseClient: MockClient = {
  id: 'client-1',
  firstName: 'Jane',
  lastName: 'Doe',
  email: 'jane@example.com',
  phone: null,
  streetAddress: '42 Broadway',
  city: 'New York',
  state: 'NY',
  zipCode: '10004',
};

function postAgreement() {
  return import('@/app/api/workspace/agreements/route').then(({ POST }) =>
    POST(new NextRequest('http://localhost/api/workspace/agreements', {
      method: 'POST',
      body: JSON.stringify({
        type: 'agreement',
        clientId: 'client-1',
        templateId: 'tpl-1',
        serviceEngagementId: 'eng-1',
      }),
    })),
  );
}

function setupLookups(templateContent: string, clientOverrides: Partial<typeof baseClient> = {}) {
  const client = { ...baseClient, ...clientOverrides };
  dbMock.select
    .mockReturnValueOnce(queryChain([{ id: 'tpl-1', version: '1.0', content: templateContent, requiredDisclosures: JSON.stringify(['fee_disclosure']) }]))
    .mockReturnValueOnce(queryChain([client]))
    .mockReturnValueOnce(queryChain([{ serviceType: 'credit_restoration' }]));
  decryptClientDataMock.mockReturnValue(client);
}

describe('POST /api/workspace/agreements placeholder & completeness refusals', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
    attachMock.mockResolvedValue({ deletion: { other: 10000 } });
    companyDetailsMock.getCompanyDetails.mockResolvedValue({ address: '100 Main St', phone: '(212) 555-0199' });
    effectiveItemsMock.loadEffectiveNegativeItemsWithAccounts.mockResolvedValue([]);
  });

  it('refuses with 409 COMPANY_DETAILS_REQUIRED naming missing address and writes nothing', async () => {
    setupLookups('<p>{{company_address}} {{company_phone}}</p>');
    companyDetailsMock.getCompanyDetails.mockResolvedValue({ address: '', phone: '(212) 555-0199' });

    const res = await postAgreement();
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe('COMPANY_DETAILS_REQUIRED');
    expect(body.error).toMatch(/address/i);
    expect(body.error).not.toMatch(/phone/i);
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(requestHooksMock.onAgreementSent).not.toHaveBeenCalled();
  });

  it('refuses with 409 COMPANY_DETAILS_REQUIRED naming missing phone and writes nothing', async () => {
    setupLookups('<p>{{company_address}} {{company_phone}}</p>');
    companyDetailsMock.getCompanyDetails.mockResolvedValue({ address: '100 Main St', phone: '' });

    const res = await postAgreement();
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe('COMPANY_DETAILS_REQUIRED');
    expect(body.error).toMatch(/phone/i);
    expect(body.error).not.toMatch(/address/i);
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('does not require company details or client address if the template does not use those placeholders', async () => {
    setupLookups('<p>{{client_name}} {{client_phone}}</p>', { streetAddress: null, city: null, state: null, zipCode: null });
    companyDetailsMock.getCompanyDetails.mockResolvedValue({ address: '', phone: '' });
    const updateChain = queryChain(undefined);
    dbMock.insert.mockReturnValue(queryChain(undefined));
    dbMock.update.mockReturnValueOnce(updateChain);

    const res = await postAgreement();
    expect(res.status).toBe(200);
    const { readAgreementContent } = await import('@/lib/db-encryption');
    const { isCiphertextValue } = await import('@/lib/encryption');
    const storedContent = (updateChain.set.mock.calls[0][0] as { content: string }).content;
    expect(isCiphertextValue(storedContent)).toBe(true);
    expect(readAgreementContent(storedContent).value).toContain('Not provided');
  });

  it('refuses with 409 CLIENT_ADDRESS_REQUIRED when any address part is missing and writes nothing', async () => {
    setupLookups('<p>{{client_address}}</p>', { zipCode: '' });

    const res = await postAgreement();
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe('CLIENT_ADDRESS_REQUIRED');
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(requestHooksMock.onAgreementSent).not.toHaveBeenCalled();
  });

  it('refuses with 409 AGREEMENT_PLACEHOLDER_UNKNOWN naming unsupported placeholders (including client_dob and client_ssn_last4) and writes nothing', async () => {
    setupLookups('<p>{{client_name}} {{client_dob}} {{client_ssn_last4}} {{custom_unknown}}</p>');

    const res = await postAgreement();
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe('AGREEMENT_PLACEHOLDER_UNKNOWN');
    expect(body.error).toContain('client_dob');
    expect(body.error).toContain('client_ssn_last4');
    expect(body.error).toContain('custom_unknown');
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(requestHooksMock.onAgreementSent).not.toHaveBeenCalled();
  });

  it.each([
    ['numeric entities', '<p>&#123;&#123;company_address&#125;&#125;</p>', /company_address|broken or split/i],
    ['named lbrace entities', '<p>&lbrace;&lbrace;company_address&rbrace;&rbrace;</p>', /company_address|broken or split/i],
    ['named lcub entities', '<p>&lcub;&lcub;company_address&rcub;&rcub;</p>', /company_address|broken or split/i],
    ['double braces split by tags', '<p>{<span>{company_address}</span>}</p>', /company_address|broken or split/i],
    ['unbalanced opening braces', '<p>{{client_name}} {{unfinished</p>', /broken or split/i],
    ['unbalanced closing braces', '<p>unfinished}} {{client_name}}</p>', /broken or split/i],
  ])('refuses rendered or broken placeholders (%s) at sending with 409 AGREEMENT_PLACEHOLDER_UNKNOWN', async (_label, content, messagePattern) => {
    setupLookups(content);

    const res = await postAgreement();
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe('AGREEMENT_PLACEHOLDER_UNKNOWN');
    expect(body.error).toMatch(messagePattern);
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('still allows saving an unfinished draft template with broken or unknown placeholders', async () => {
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { POST } = await import('@/app/api/workspace/agreements/route');
    const res = await POST(new NextRequest('http://localhost/api/workspace/agreements', {
      method: 'POST',
      body: JSON.stringify({
        type: 'template',
        name: 'Draft WIP',
        content: '<p>{{unfinished {<span>{company_address}</span>} {{client_dob}}</p>',
      }),
    }));
    expect(res.status).toBe(200);
    expect(dbMock.insert).toHaveBeenCalledTimes(1);
  });

  it('refuses with 500 CLIENT_PII_UNREADABLE when client address cannot be decrypted and writes nothing', async () => {
    setupLookups('<p>{{client_address}}</p>', { streetAddress: '[decryption-failed]' });

    const res = await postAgreement();
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.code).toBe('CLIENT_PII_UNREADABLE');
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('refuses with 500 CLIENT_PII_UNREADABLE when an adverse item creditor name cannot be decrypted and writes nothing', async () => {
    setupLookups('<div>{{adverse_items_list}}</div>');
    effectiveItemsMock.loadEffectiveNegativeItemsWithAccounts.mockResolvedValue([
      {
        id: 'neg-1',
        creditorName: '[decryption-failed]',
        itemType: 'collection',
        onTransunion: true,
        onExperian: false,
        onEquifax: false,
        bureau: null,
        account: null,
      },
    ]);

    const res = await postAgreement();
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.code).toBe('CLIENT_PII_UNREADABLE');
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });
});
