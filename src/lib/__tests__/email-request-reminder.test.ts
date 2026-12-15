import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
const loggerMock = vi.hoisted(() => ({ logServerEvent: vi.fn() }));
vi.mock('@/lib/server-logger', () => loggerMock);
vi.mock('@/lib/client-display-identity', () => ({ decryptClientName: () => ({ firstName: 'Ann', lastName: 'Lee', fullName: 'Ann Lee' }) }));

import { DEFAULT_EMAIL_TEMPLATES, HTML_ESCAPED_VARIABLES, renderTemplate, sendAutomatedEmail, triggerAutomation } from '@/lib/email-service';

const template = DEFAULT_EMAIL_TEMPLATES.find((t) => t.triggerType === 'request_reminder');

describe('request_reminder default template', () => {
  it('names the request in the subject and tells the client they can ignore it once done', () => {
    expect(template).toBeDefined();
    expect(renderTemplate(template!.subject, { request_label: 'upload your government ID' })).toBe('Reminder: upload your government ID');
    const html = renderTemplate(template!.htmlContent, { client_first_name: 'Ann', request_label: 'upload your government ID' }, { escapeKeys: HTML_ESCAPED_VARIABLES });
    expect(html).toContain('upload your government ID');
    expect(html).toContain("If you've already done this, you can ignore this email.");
    expect(template!.textContent).toContain("If you've already done this, you can ignore this email.");
  });

  it('links only to the plain portal URL', () => {
    const links = [...template!.htmlContent.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
    expect(links).toEqual(['{{portal_url}}/portal']);
  });

  it('escapes the client-entered first name and the label in the HTML body', () => {
    const html = renderTemplate(template!.htmlContent, { client_first_name: '<img src=x>', request_label: '<b>x</b>' }, { escapeKeys: HTML_ESCAPED_VARIABLES });
    expect(html).not.toContain('<img src=x>');
    expect(html).toContain('&lt;img src=x&gt;');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
  });

  it('uses no personal data beyond the first name', () => {
    const used = [...template!.htmlContent.matchAll(/\{\{\s*(\w+)\s*\}\}/g), ...template!.textContent.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]);
    expect(new Set(used)).toEqual(new Set(['client_first_name', 'request_label', 'portal_url', 'company_name', 'company_phone']));
  });
});

describe('sendAutomatedEmail after a delivered send', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('RESEND_API_KEY', '');
    vi.stubEnv('SENDGRID_API_KEY', '');
    vi.stubEnv('SMTP_HOST', '');
    vi.stubEnv('NODE_ENV', 'test');
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'c-1', firstName: 'x', lastName: 'y', email: 'a@example.com' }]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([{ id: 't-1', subject: 'Reminder: {{request_label}}', htmlContent: '<p>{{request_label}}</p>', textContent: null }]));
  });

  it('logs the send with the request id in metadata', async () => {
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const result = await sendAutomatedEmail('c-1', 'request_reminder', { request_label: 'sign your service agreement' }, { request_id: 'r-1' });
    expect(result.success).toBe(true);
    const logged = (dbMock.insert.mock.results[0].value as ReturnType<typeof queryChain>).values.mock.calls[0][0];
    expect(logged).toEqual(expect.objectContaining({ triggerType: 'request_reminder', status: 'sent' }));
    expect(JSON.parse(logged.metadata)).toEqual(expect.objectContaining({ request_id: 'r-1' }));
  });

  it('still reports success when the email went out but the send log could not be written', async () => {
    dbMock.insert.mockImplementation(() => { throw new Error('log table down'); });
    const result = await sendAutomatedEmail('c-1', 'request_reminder', { request_label: 'x' });
    expect(result).toEqual(expect.objectContaining({ success: true, logId: '' }));
    expect(loggerMock.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({ level: 'error', event: 'email.send_log.write_failed' }));
  });
});

describe('triggerAutomation send count', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('RESEND_API_KEY', '');
    vi.stubEnv('SENDGRID_API_KEY', '');
    vi.stubEnv('SMTP_HOST', '');
    vi.stubEnv('NODE_ENV', 'test');
    dbMock.insert.mockReturnValue(queryChain(undefined));
  });

  it('returns 0 when no active rule matches the trigger', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ archivedAt: null }])).mockReturnValueOnce(queryChain([]));
    expect(await triggerAutomation('invoice_issued', 'c-1', {})).toBe(0);
  });

  it('sends nothing for an archived client and reads no rules', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ archivedAt: new Date('2026-12-01T00:00:00Z') }]));
    expect(await triggerAutomation('invoice_issued', 'c-1', { invoice_number: 'INV-1' })).toBe(0);
    expect(dbMock.select).toHaveBeenCalledTimes(1);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('returns the number of emails sent successfully', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ archivedAt: null }]))
      .mockReturnValueOnce(queryChain([{ id: 'rule-1', conditions: null, delayMinutes: 0 }]))
      .mockReturnValueOnce(queryChain([{ id: 'c-1', firstName: 'x', lastName: 'y', email: 'a@example.com' }]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([{ id: 't-1', subject: 'Invoice {{invoice_number}}', htmlContent: '<p>x</p>', textContent: null }]));
    expect(await triggerAutomation('invoice_issued', 'c-1', { invoice_number: 'INV-1' })).toBe(1);
  });

  it('does not count a send that failed', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([{ id: 'rule-1', conditions: null, delayMinutes: 0 }]))
      .mockReturnValueOnce(queryChain([]));
    expect(await triggerAutomation('invoice_issued', 'missing-client', {})).toBe(0);
  });
});
