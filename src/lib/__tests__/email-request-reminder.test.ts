import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/client-display-identity', () => ({ decryptClientName: () => ({ firstName: 'Ann', lastName: 'Lee', fullName: 'Ann Lee' }) }));

import { DEFAULT_EMAIL_TEMPLATES, HTML_ESCAPED_VARIABLES, renderTemplate, triggerAutomation } from '@/lib/email-service';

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

describe('triggerAutomation delivery report', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('RESEND_API_KEY', '');
    vi.stubEnv('SENDGRID_API_KEY', '');
    vi.stubEnv('SMTP_HOST', '');
  });

  it('reports no rules when none is active', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    await expect(triggerAutomation('request_reminder', 'c-1', {})).resolves.toEqual({ rules: 0, sent: 0, failed: 0 });
  });

  it('counts a refused send as failed', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'rule-1', conditions: null, delayMinutes: 0 }]))
      .mockReturnValueOnce(queryChain([{ id: 'c-1', firstName: 'x', lastName: 'y', email: 'a@example.com' }]))
      .mockReturnValueOnce(queryChain([{ emailEnabled: false }]));
    await expect(triggerAutomation('request_reminder', 'c-1', {})).resolves.toEqual({ rules: 1, sent: 0, failed: 1 });
  });

  it('counts a delivered send as sent', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'rule-1', conditions: null, delayMinutes: 0 }]))
      .mockReturnValueOnce(queryChain([{ id: 'c-1', firstName: 'x', lastName: 'y', email: 'a@example.com' }]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([{ id: 't-1', subject: 'Reminder: {{request_label}}', htmlContent: '<p>{{request_label}}</p>', textContent: null }]));
    dbMock.insert.mockReturnValue(queryChain(undefined));
    await expect(triggerAutomation('request_reminder', 'c-1', { request_label: 'sign your service agreement' }, { request_id: 'r-1' }))
      .resolves.toEqual({ rules: 1, sent: 1, failed: 0 });
    const logged = (dbMock.insert.mock.results[0].value as ReturnType<typeof queryChain>).values.mock.calls[0][0];
    expect(logged).toEqual(expect.objectContaining({ triggerType: 'request_reminder', status: 'sent' }));
    expect(JSON.parse(logged.metadata)).toEqual(expect.objectContaining({ request_id: 'r-1' }));
  });
});
