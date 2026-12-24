import { beforeEach, describe, expect, it, vi } from 'vitest';

/** A query builder whose every call chains and which resolves to the given result. */
function chain(result: unknown = []) {
  const target: Record<string, unknown> = {};
  const proxy: unknown = new Proxy(target, {
    get(_, key) {
      if (key === 'then') return (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => Promise.resolve(result).then(resolve, reject);
      return () => proxy;
    },
  });
  return proxy;
}

const report = { id: 'rep-1', clientId: 'c-1', serviceEngagementId: 'e-1', fileUrl: 'k', fileType: 'html', bureau: 'transunion', uploadedAt: new Date('2025-01-01') };
const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), delete: vi.fn(), transaction: vi.fn() }));
const hooksMock = vi.hoisted(() => ({ onCreditReportImported: vi.fn() }));
const parsed = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
const normalized = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/client-requests/hooks', () => hooksMock);
vi.mock('@/lib/r2-storage', () => ({ getFileFromR2: vi.fn(async () => Buffer.from('<html></html>')) }));
vi.mock('@/lib/parsers/html-parser', () => ({ parseHtmlCreditReport: vi.fn(() => parsed.value) }));
vi.mock('@/lib/credit-report-normalization/normalize-report', () => ({ normalizeCreditReport: vi.fn(() => normalized.value) }));
vi.mock('@/lib/credit-account-ingest', () => ({ buildCreditAccountDerivedFields: vi.fn(() => ({ completenessScore: 100, missingFields: [], remarks: null })) }));
vi.mock('@/lib/credit-account-bureau-presence', () => ({ getAccountBureaus: vi.fn(() => ['transunion']) }));
vi.mock('@/lib/cross-bureau-loader', () => ({ loadComparableTradelines: vi.fn(async () => []) }));
vi.mock('@/lib/item-timeline-loader', () => ({ loadTimelineFindings: vi.fn(async () => []) }));
const retryMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing-retry', () => ({ retryBillingWaitingOn: retryMock, finishPendingBilling: vi.fn(async () => 'retry') }));
vi.mock('@/lib/post-import-billing', () => ({ runPostImportBilling: vi.fn(async () => undefined) }));

import { creditScoreHistory } from '@/db/schema';
import { analyzeCreditReport } from '@/lib/credit-analysis';

const account = { creditorName: 'Bank', accountNumber: '1234', accountStatus: 'open', paymentStatus: 'current', accountType: 'revolving' };

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.select.mockReturnValueOnce(chain([report])).mockReturnValueOnce(chain([])).mockReturnValueOnce(chain([]))
    .mockReturnValueOnce(chain([{ id: report.id }])).mockImplementation(() => chain([]));
  dbMock.transaction.mockImplementation(async (run) => {
    const result = await run(dbMock);
    expect(hooksMock.onCreditReportImported).not.toHaveBeenCalled();
    return result;
  });
  // The first update is the processing claim: it must return the claimed row.
  dbMock.update.mockImplementation(() => chain([{ id: 'rep-1' }]));
  dbMock.insert.mockImplementation(() => chain([]));
  dbMock.delete.mockImplementation(() => chain([]));
});

describe('analyzeCreditReport closes re-import requests', () => {
  it('retries the notice on a later approval, and never for a request opened after the upload', async () => {
    dbMock.select.mockReset().mockReturnValueOnce(chain([report])).mockReturnValueOnce(chain([{ id: report.id }])).mockImplementation(() => chain([]));
    parsed.value = { accounts: [account], negativeItems: [], inquiries: [], scores: {}, summary: {} };
    normalized.value = { accounts: [{ account }], negativeItems: [], warnings: [] };
    await analyzeCreditReport('rep-1', { reviewDecision: 'approved', claimed: true, claimedAt: new Date() });
    // The cutoff is the upload time, not the approval time.
    expect(hooksMock.onCreditReportImported).toHaveBeenCalledExactlyOnceWith('c-1', 'e-1', report.uploadedAt);
    expect(retryMock).not.toHaveBeenCalled();
  });

  it('retries billing that waited on this report once a re-parse of it is approved', async () => {
    dbMock.select.mockReset().mockReturnValueOnce(chain([{ ...report, parsedAt: new Date('2025-01-02') }])).mockReturnValueOnce(chain([{ id: report.id }])).mockImplementation(() => chain([]));
    parsed.value = { accounts: [account], negativeItems: [], inquiries: [], scores: {}, summary: {} };
    normalized.value = { accounts: [{ account }], negativeItems: [], warnings: [] };
    await analyzeCreditReport('rep-1', { reviewDecision: 'approved', claimed: true, claimedAt: new Date() });
    expect(retryMock).toHaveBeenCalledExactlyOnceWith('rep-1');
  });
  it('fires once the report is saved as completed but waiting for parser review', async () => {
    parsed.value = { accounts: [], negativeItems: [], scores: {}, summary: {}, detectedSource: { source: 'unknown', confidence: 'low', signatures: [] } };
    normalized.value = { accounts: [], negativeItems: [], warnings: [] };
    await analyzeCreditReport('rep-1');
    expect(hooksMock.onCreditReportImported).toHaveBeenCalledTimes(1);
    expect(hooksMock.onCreditReportImported).toHaveBeenCalledWith('c-1', 'e-1', expect.any(Date));
    expect(dbMock.insert.mock.calls.map(([table]) => table)).not.toContain(creditScoreHistory);
  });

  it('fires once the report is saved as completed and approved', async () => {
    parsed.value = {
      accounts: [account], negativeItems: [], inquiries: [], scores: { transunion: 650 }, summary: {},
      detectedSource: { source: 'identityiq', confidence: 'high', signatures: [] },
    };
    normalized.value = { accounts: [{ account }], negativeItems: [], warnings: [] };
    await analyzeCreditReport('rep-1');
    expect(hooksMock.onCreditReportImported).toHaveBeenCalledTimes(1);
    expect(hooksMock.onCreditReportImported).toHaveBeenCalledWith('c-1', 'e-1', expect.any(Date));
    // Proves the approved branch ran: score history is written only there.
    expect(dbMock.insert.mock.calls.map(([table]) => table)).toContain(creditScoreHistory);
  });

  it('does not fire when the analysis fails', async () => {
    parsed.value = {};
    normalized.value = { accounts: undefined };
    await expect(analyzeCreditReport('rep-1')).rejects.toThrow();
    expect(hooksMock.onCreditReportImported).not.toHaveBeenCalled();
  });
});
