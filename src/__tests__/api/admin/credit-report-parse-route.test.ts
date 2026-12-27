// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { adminUser } from '@/__tests__/fixtures/capability';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const analyzeMock = vi.hoisted(() => vi.fn());
const lookupMock = vi.hoisted(() => vi.fn());
const duplicateMock = vi.hoisted(() => vi.fn());
const limiterMock = vi.hoisted(() => vi.fn());
const logServerEventMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/credit-analysis', () => ({ analyzeCreditReport: analyzeMock }));
vi.mock('@/db/client', () => ({ db: { select: () => ({ from: () => ({ where: () => ({ limit: lookupMock }) }) }) } }));
vi.mock('@/lib/credit-report-duplicates', () => ({ findLiveDuplicate: duplicateMock }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: logServerEventMock }));
vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  sensitiveLimiter: { limit: limiterMock },
}));

import { ReportBusyError } from '@/lib/credit-report-claim';
import { PdfTooLargeError, ScannedPdfError } from '@/lib/parsers/pdf-text';
import { BILLING_EVIDENCE_MESSAGE, ReparseConflict } from '@/lib/report-reparse';

const call = async (init?: RequestInit) => {
  const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parse/route');
  return POST(new Request('http://localhost/x', { method: 'POST', ...init }) as never, { params: Promise.resolve({ id: 'r1' }) });
};

describe('POST /api/workspace/credit-reports/[id]/parse', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
    limiterMock.mockResolvedValue({ success: true, limit: 5, remaining: 4, reset: 1_800_000_000 });
    lookupMock.mockResolvedValue([{ clientId: 'c1', fileHash: 'abc' }]);
    duplicateMock.mockResolvedValue(null);
    analyzeMock.mockResolvedValue(undefined);
  });

  it('parses a report and answers 200', async () => {
    const response = await call();
    expect(response.status).toBe(200);
    expect(analyzeMock).toHaveBeenCalledWith('r1');
    expect(duplicateMock).toHaveBeenCalledWith('c1', 'abc', 'r1');
  });

  it('returns 409, not 500, when a failed or rejected report collides with a newer live duplicate', async () => {
    duplicateMock.mockResolvedValue({ id: 'newer' });
    const response = await call();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'DUPLICATE_REPORT' });
    expect(analyzeMock).not.toHaveBeenCalled();
  });

  it('returns 409 when the live-hash index refuses the claim after the check (concurrent upload)', async () => {
    analyzeMock.mockRejectedValue(Object.assign(new Error('duplicate key value'), { code: '23505', constraint: 'credit_reports_client_file_hash_live_key' }));
    const response = await call();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'DUPLICATE_REPORT' });
  });

  it('returns 422 with SCANNED_PDF_UNSUPPORTED for a PDF with no readable text', async () => {
    analyzeMock.mockRejectedValue(new ScannedPdfError());
    const response = await call();
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: 'SCANNED_PDF_UNSUPPORTED', error: expect.stringMatching(/scanned/i) });
  });

  it('returns 422 with PDF_TOO_MANY_PAGES for an oversized PDF', async () => {
    analyzeMock.mockRejectedValue(new PdfTooLargeError(501));
    const response = await call();
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: 'PDF_TOO_MANY_PAGES', error: expect.stringMatching(/500 allowed/i) });
  });

  it('returns 409 when another parse already holds the report', async () => {
    analyzeMock.mockRejectedValue(new ReportBusyError());
    const response = await call();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'REPORT_PROCESSING' });
  });

  it('surfaces the billing-evidence refusal code and message instead of the generic conflict text', async () => {
    analyzeMock.mockRejectedValue(new ReparseConflict(BILLING_EVIDENCE_MESSAGE, 'REPORT_IS_BILLING_EVIDENCE'));
    const response = await call();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: 'REPORT_IS_BILLING_EVIDENCE', error: BILLING_EVIDENCE_MESSAGE });
  });

  it('keeps REPARSE_CONFLICT for an unmatched-row conflict', async () => {
    analyzeMock.mockRejectedValue(new ReparseConflict());
    const response = await call();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'REPARSE_CONFLICT' });
  });

  it('skips the duplicate check for a legacy report with no hash', async () => {
    lookupMock.mockResolvedValue([{ clientId: 'c1', fileHash: null }]);
    expect((await call()).status).toBe(200);
    expect(duplicateMock).not.toHaveBeenCalled();
  });

  it('returns 403 without the capability', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    expect((await call()).status).toBe(403);
    expect(analyzeMock).not.toHaveBeenCalled();
  });

  it('still accepts an empty JSON object body', async () => {
    const response = await call({
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(200);
    expect(analyzeMock).toHaveBeenCalledWith('r1');
    expect(logServerEventMock.mock.calls.filter(([entry]) => entry?.level === 'error')).toEqual([]);
  });

  it.each([
    ['malformed JSON', 'application/json', '{not json'],
    ['plain text', 'text/plain', 'not json'],
    ['unexpected JSON payload', 'application/json', JSON.stringify({ unexpected: true })],
  ])('returns 400 without error-logging or parsing for %s', async (_label, contentType, body) => {
    const response = await call({
      headers: { 'content-type': contentType },
      body,
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid request payload' });
    expect(lookupMock).not.toHaveBeenCalled();
    expect(duplicateMock).not.toHaveBeenCalled();
    expect(analyzeMock).not.toHaveBeenCalled();
    expect(logServerEventMock.mock.calls.filter(([entry]) => entry?.level === 'error')).toEqual([]);
  });

  it('returns 403 before validating a malformed body when unauthorized', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const response = await call({
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });

    expect(response.status).toBe(403);
    expect(lookupMock).not.toHaveBeenCalled();
    expect(analyzeMock).not.toHaveBeenCalled();
    expect(logServerEventMock.mock.calls.filter(([entry]) => entry?.level === 'error')).toEqual([]);
  });
});
