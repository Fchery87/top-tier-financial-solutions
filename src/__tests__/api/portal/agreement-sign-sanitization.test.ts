import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { sanitizeHtml } from '@/lib/safe-html';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), transaction: vi.fn() }));
const lockMock = vi.hoisted(() => vi.fn());
const getSessionMock = vi.hoisted(() => vi.fn());
const requestHooksMock = vi.hoisted(() => ({ onAgreementSigned: vi.fn(), onAgreementExpired: vi.fn() }));
const headersMock = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: dbMock }));
const portalClientMock = vi.hoisted(() => ({ findPortalClientId: vi.fn(async () => 'client-1') }));
vi.mock('@/lib/portal/client', () => portalClientMock);
vi.mock('@/lib/client-requests/hooks', () => requestHooksMock);
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: getSessionMock } } }));
vi.mock('next/headers', () => ({ headers: headersMock }));
vi.mock('@/lib/client-fee-terms-store', () => ({ lockTermsForAgreement: lockMock }));
vi.mock('@/lib/client-display-identity', () => ({ decryptClientName: () => ({ fullName: '<img src=x onerror=alert(1)>Jo' }) }));

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

function sign(body: Record<string, unknown>) {
  return import('@/app/api/portal/agreement/sign/route').then(({ POST }) =>
    POST(new NextRequest('http://localhost/x', {
      method: 'POST',
      body: JSON.stringify({ agreementId: 'agr-1', signatureType: 'typed', signatureData: 'Jo Client', ...body }),
    })),
  );
}

function arrange(content: string) {
  dbMock.select
    .mockReturnValueOnce(queryChain([{ id: 'client-1', email: '"><script>x</script>@e.com', firstName: 'a', lastName: 'b' }]))
    .mockReturnValueOnce(queryChain([{ id: 'agr-1', clientId: 'client-1', status: 'pending', content, expiresAt: null }]))
    .mockReturnValueOnce(queryChain([]));
  lockMock.mockResolvedValue({ result: 'locked' });
  const signUpdate = queryChain([{ id: 'agr-1' }]);
  dbMock.update.mockReturnValueOnce(signUpdate).mockReturnValue(queryChain(undefined));
  dbMock.insert.mockReturnValue(queryChain(undefined));
  return signUpdate;
}

describe('POST /api/portal/agreement/sign input hardening', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    portalClientMock.findPortalClientId.mockResolvedValue('client-1');
    getSessionMock.mockResolvedValue({ user: { id: 'u1' } });
    headersMock.mockImplementation(async () => new Headers({ 'user-agent': '"><script>ua()</script>', 'x-forwarded-for': '<b>1.2.3.4</b>' }));
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
  });

  it.each([
    ['regex-injection key', { '}}|[\\s\\S]+|{{': 'AB' }],
    ['key with uppercase', { Bad: 'AB' }],
    ['key too long', { ['a'.repeat(65)]: 'AB' }],
    ['oversized initial value', { initial_documents: 'ABCDEFG' }],
    ['non-letter initial value', { initial_documents: '<b>' }],
    ['empty initial value', { initial_documents: '' }],
    ['non-string initial value', { initial_documents: 5 }],
    ['placeholder outside the initials set', { cancellation_deadline: 'AB' }],
    ['signature placeholder', { client_signature: 'AB' }],
  ])('rejects %s with 400 and no writes', async (_name, initials) => {
    const response = await sign({ initials });
    expect(response.status).toBe(400);
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it.each([
    'javascript:alert(1)',
    'data:text/html;base64,PHNjcmlwdD4=',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'data:image/png;base64,AAA" onerror="alert(1)',
    'data:image/png;base64,AAA\n',
  ])('rejects invalid drawn signature %j with 400 and no writes', async (signatureData) => {
    const response = await sign({ signatureType: 'drawn', signatureData });
    expect(response.status).toBe(400);
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('rejects an unknown signature type', async () => {
    expect((await sign({ signatureType: 'sneaky' })).status).toBe(400);
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  it('replaces initials placeholders literally and escapes every interpolated value', async () => {
    const signUpdate = arrange('<p>{{initial_documents}} and {{initial_documents}} a.b {{client_signature}}</p>');
    const response = await sign({ initials: { initial_documents: 'AB' }, signatureData: '<script>alert(1)</script> $& $\'' });
    expect(response.status).toBe(200);

    const { readAgreementContent } = await import('@/lib/db-encryption');
    const { isCiphertextValue } = await import('@/lib/encryption');
    const saved = signUpdate.set.mock.calls[0][0] as { content: string };
    expect(isCiphertextValue(saved.content)).toBe(true);
    const plainContent = readAgreementContent(saved.content).value!;
    expect(plainContent).not.toContain('{{initial_documents}}');
    expect(plainContent.match(/>AB<\/span>/g)).toHaveLength(2);
    expect(plainContent).toContain('a.b');
    expect(plainContent).not.toMatch(/<script|<img src=x|<b>1\.2\.3\.4/);
    expect(plainContent).toContain('&lt;script&gt;alert(1)&lt;/script&gt; $&amp; $&#39;'); // literal, no $-pattern expansion
    expect(plainContent).toContain('&lt;img src=x onerror=alert(1)&gt;Jo');
    expect(plainContent).toContain('&quot;&gt;&lt;script&gt;ua()');
  });

  it('accepts a valid drawn PNG signature, preserves the image in stored content, and keeps visible text after portal sanitization', async () => {
    const signUpdate = arrange('<p>{{client_signature}}</p>');
    const response = await sign({ signatureType: 'drawn', signatureData: PNG });
    expect(response.status).toBe(200);
    const { readAgreementContent } = await import('@/lib/db-encryption');
    const { isCiphertextValue } = await import('@/lib/encryption');
    const rawStoredContent = (signUpdate.set.mock.calls[0][0] as { content: string }).content;
    expect(isCiphertextValue(rawStoredContent)).toBe(true);
    const storedContent = readAgreementContent(rawStoredContent).value!;
    expect(storedContent.match(new RegExp(`<img src="${PNG.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`, 'g'))).toHaveLength(2);
    expect(storedContent.match(/Signed electronically \(drawn signature\)/g)).toHaveLength(2);

    const displayed = sanitizeHtml(storedContent);
    expect(displayed).not.toContain('<img');
    expect(displayed.match(/Signed electronically \(drawn signature\)/g)).toHaveLength(2);
  });

  it('accepts a valid JPEG drawn signature', async () => {
    arrange('<p>{{client_signature}}</p>');
    expect((await sign({ signatureType: 'drawn', signatureData: 'data:image/jpeg;base64,/9j/4AAQ+=' })).status).toBe(200);
  });
});
