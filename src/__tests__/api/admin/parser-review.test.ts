import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const billingMock = vi.hoisted(() => ({ runPostImportBilling: vi.fn() }));
const storeMock = vi.hoisted(() => ({ reviewParserReport: vi.fn() }));
const analysisMock = vi.hoisted(() => ({ analyzeCreditReport: vi.fn() }));
const releaseMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/credit-report-claim', async original => ({ ...await original<typeof import('@/lib/credit-report-claim')>(), releaseReportClaim: releaseMock }));

vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/post-import-billing', () => billingMock);
const retryMock = vi.hoisted(() => vi.fn());
const finishMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing-retry', () => ({ retryBillingWaitingOn: retryMock, finishPendingBilling: finishMock }));
vi.mock('@/lib/parser-review-store', () => storeMock);
vi.mock('@/lib/credit-analysis', () => analysisMock);
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));

const context = { params: Promise.resolve({ id: 'rep-1' }) };
const post = (body: unknown) => new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify(body) });

describe('parser review route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
  });

  it('refuses without disputes:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    const response = await POST(post({ decision: 'approve' }), context);
    expect(requireCapabilityMock).toHaveBeenCalledWith('disputes:write');
    expect(response.status).toBe(403);
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
  });

  it('returns 400 for an unknown decision', async () => {
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    expect((await POST(post({ decision: 'maybe' }), context)).status).toBe(400);
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
  });

  it('approving a needs_review report runs the full ingestion once and not billing separately', async () => {
    storeMock.reviewParserReport.mockResolvedValue({ result: 'updated', parserReviewStatus: 'approved', transitioned: true, changed: true });
    analysisMock.analyzeCreditReport.mockResolvedValue(undefined);
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    const response = await POST(post({ decision: 'approve' }), context);
    await expect(response.json()).resolves.toEqual({ parser_review_status: 'approved' });
    expect(storeMock.reviewParserReport).toHaveBeenCalledWith({ reportId: 'rep-1', decision: 'approve', actorUserId: adminUser.id, now: expect.any(Date) });
    expect(analysisMock.analyzeCreditReport).toHaveBeenCalledTimes(1);
    expect(analysisMock.analyzeCreditReport).toHaveBeenCalledWith('rep-1', { reviewDecision: 'approved', claimed: true, claimedAt: expect.any(Date) });
    // Ingestion ends with billing; a second runPostImportBilling here would run it twice.
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
  });

  it('passes the store refusal for billing-evidence reports through, without reading storage or parsing', async () => {
    storeMock.reviewParserReport.mockResolvedValue({ result: 'rejected', status: 409, code: 'REPORT_IS_BILLING_EVIDENCE', error: 'cited as billing evidence' });
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    const response = await POST(post({ decision: 'approve' }), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ code: 'REPORT_IS_BILLING_EVIDENCE', error: 'cited as billing evidence' });
    expect(analysisMock.analyzeCreditReport).not.toHaveBeenCalled();
  });

  it('surfaces the ReparseConflict code and message when ingestion is refused at write time', async () => {
    const { ReparseConflict } = await import('@/lib/report-reparse');
    storeMock.reviewParserReport.mockResolvedValue({ result: 'updated', parserReviewStatus: 'approved', transitioned: true, changed: true });
    analysisMock.analyzeCreditReport.mockRejectedValue(new ReparseConflict('cited as billing evidence', 'REPORT_IS_BILLING_EVIDENCE'));
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    const response = await POST(post({ decision: 'approve' }), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ code: 'REPORT_IS_BILLING_EVIDENCE', error: 'cited as billing evidence' });
  });

  it('a second approval is a no-op: no ingestion and no billing', async () => {
    storeMock.reviewParserReport.mockResolvedValue({ result: 'updated', parserReviewStatus: 'approved', transitioned: false, changed: false });
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    const response = await POST(post({ decision: 'approve' }), context);
    expect(response.status).toBe(200);
    expect(analysisMock.analyzeCreditReport).not.toHaveBeenCalled();
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
  });

  it('reports an incomplete billing retry without re-ingesting the report', async () => {
    storeMock.reviewParserReport.mockResolvedValue({ result: 'updated', parserReviewStatus: 'approved', transitioned: false, changed: false, resumed: true });
    billingMock.runPostImportBilling.mockResolvedValue('retry');
    finishMock.mockResolvedValueOnce('retry').mockResolvedValueOnce(undefined);
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    const response = await POST(post({ decision: 'approve' }), context);
    expect(await response.json()).toMatchObject({ parser_review_status: 'approved', billing_pending: true });
    expect(analysisMock.analyzeCreditReport).not.toHaveBeenCalled();
    expect(releaseMock).toHaveBeenCalledWith('rep-1', expect.any(Date), 'retry');
    expect(retryMock).toHaveBeenCalledExactlyOnceWith('rep-1');
    expect(finishMock).toHaveBeenCalledAfter(releaseMock);
    // The report it waited on was approved while this run held the claim: the second look finishes the checks.
    expect(await (await POST(post({ decision: 'approve' }), context)).json()).toEqual({ parser_review_status: 'approved' });
  });

  it('approving a previously rejected report again re-runs billing only (its data is already ingested)', async () => {
    storeMock.reviewParserReport.mockResolvedValue({ result: 'updated', parserReviewStatus: 'approved', transitioned: false, changed: true });
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    await POST(post({ decision: 'approve' }), context);
    expect(analysisMock.analyzeCreditReport).not.toHaveBeenCalled();
    expect(billingMock.runPostImportBilling).toHaveBeenCalledTimes(1);
    const claim = storeMock.reviewParserReport.mock.calls[0][0].now;
    expect(billingMock.runPostImportBilling).toHaveBeenCalledWith({ reportId: 'rep-1', now: expect.any(Date), claimedAt: claim });
    expect(releaseMock).toHaveBeenCalledWith('rep-1', claim, undefined);
    expect(releaseMock).toHaveBeenCalledAfter(billingMock.runPostImportBilling);
    expect(retryMock).toHaveBeenCalledExactlyOnceWith('rep-1');
    expect(retryMock).toHaveBeenCalledAfter(releaseMock);
    expect(finishMock).not.toHaveBeenCalled();
  });

  it('returns a generic 500 when ingestion fails after approval, without raw error text', async () => {
    storeMock.reviewParserReport.mockResolvedValue({ result: 'updated', parserReviewStatus: 'approved', transitioned: true, changed: true });
    analysisMock.analyzeCreditReport.mockRejectedValue(new Error('relation "secret" does not exist'));
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    const response = await POST(post({ decision: 'approve' }), context);
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain('secret');
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
  });

  it('returns a generic, logged 500 when the store throws (no raw database error)', async () => {
    storeMock.reviewParserReport.mockRejectedValue(new Error('duplicate key value violates secret_index'));
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    const response = await POST(post({ decision: 'approve' }), context);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('secret_index');
    expect(analysisMock.analyzeCreditReport).not.toHaveBeenCalled();
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
  });

  it('passes a DUPLICATE_REPORT refusal through as 409 with its code', async () => {
    storeMock.reviewParserReport.mockResolvedValue({ result: 'rejected', status: 409, code: 'DUPLICATE_REPORT', error: 'dup' });
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    const response = await POST(post({ decision: 'approve' }), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'DUPLICATE_REPORT' });
  });

  it('maps a store refusal to its status and does not run billing', async () => {
    storeMock.reviewParserReport.mockResolvedValue({ result: 'rejected', status: 409, code: 'PARSE_NOT_COMPLETED', error: 'nope' });
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    expect((await POST(post({ decision: 'approve' }), context)).status).toBe(409);
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
    expect(analysisMock.analyzeCreditReport).not.toHaveBeenCalled();
  });

  it('reject does not run billing', async () => {
    storeMock.reviewParserReport.mockResolvedValue({ result: 'updated', parserReviewStatus: 'rejected', transitioned: false, changed: true });
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parser-review/route');
    const response = await POST(post({ decision: 'reject' }), context);
    await expect(response.json()).resolves.toEqual({ parser_review_status: 'rejected' });
    expect(billingMock.runPostImportBilling).not.toHaveBeenCalled();
  });
});
