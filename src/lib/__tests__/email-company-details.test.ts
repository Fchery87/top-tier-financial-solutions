import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn() }));
const loggerMock = vi.hoisted(() => ({ logServerEvent: vi.fn() }));
const companyDetailsMock = vi.hoisted(() => ({ getCompanyDetails: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/server-logger', () => loggerMock);
vi.mock('@/lib/company-details', () => companyDetailsMock);
vi.mock('@/lib/client-display-identity', () => ({
  decryptClientName: () => ({ firstName: 'Ann', lastName: 'Lee', fullName: 'Ann Lee' }),
}));

import { sendAutomatedEmail } from '@/lib/email-service';

describe('sendAutomatedEmail company details integration', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('RESEND_API_KEY', 're_test_key');
    vi.stubEnv('EMAIL_FROM', 'noreply@example.com');
    vi.stubEnv('COMPANY_ADDRESS', '999 Env St');
    vi.stubEnv('COMPANY_PHONE', '(555) 000-0000');
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'c-1', firstName: 'x', lastName: 'y', email: 'ann@example.com' }]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([{
        id: 't-1',
        subject: 'Hello from {{company_name}}',
        htmlContent: '<p>{{company_address}} | {{company_phone}}</p>',
        textContent: '{{company_address}} | {{company_phone}}',
      }]));
    dbMock.insert.mockReturnValue(queryChain(undefined));
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.unstubAllEnvs();
  });

  it('uses company_address and company_phone from the company-details loader and escapes HTML', async () => {
    companyDetailsMock.getCompanyDetails.mockResolvedValue({
      address: '100 Main & Broad <Suite 2>\nNew York, NY 10001',
      phone: '(212) 555-0199',
    });
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 }));
    global.fetch = fetchMock as typeof fetch;

    const result = await sendAutomatedEmail('c-1', 'welcome');

    expect(result.success).toBe(true);
    const payload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(payload.html).toContain('100 Main &amp; Broad &lt;Suite 2&gt;');
    expect(payload.html).toContain('(212) 555-0199');
    expect(payload.text).toContain('100 Main & Broad <Suite 2>');
    expect(payload.text).toContain('(212) 555-0199');
  });

  it('falls back to env vars and still sends the email if reading company details fails', async () => {
    companyDetailsMock.getCompanyDetails.mockRejectedValue(new Error('db hiccup'));
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ id: 'msg-2' }), { status: 200 }));
    global.fetch = fetchMock as typeof fetch;

    const result = await sendAutomatedEmail('c-1', 'welcome');

    expect(result.success).toBe(true);
    const payload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(payload.html).toContain('999 Env St');
    expect(payload.html).toContain('(555) 000-0000');
    expect(loggerMock.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({
      level: 'error',
      event: 'email.company_details.load_failed',
    }));
  });
});
