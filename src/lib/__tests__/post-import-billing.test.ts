import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const detectionMock = vi.hoisted(() => ({ runDeletionDetection: vi.fn() }));
const logMock = vi.hoisted(() => ({ logServerEvent: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/deletion-detection', () => detectionMock);
vi.mock('@/lib/server-logger', () => logMock);
const reinsertionMock = vi.hoisted(() => ({ runReinsertionCheck: vi.fn() }));
vi.mock('@/lib/reinsertion-check', () => reinsertionMock);

const now = new Date('2024-03-01');

describe('runPostImportBilling', () => {
  it('passes the original import claim to both billing writers, independently of billing time', async () => {
    const claimedAt = new Date(now.getTime() - 3000);
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1', engagementId: 'e1', reviewStatus: 'approved' }]))
      .mockReturnValueOnce(queryChain([{ id: 'e1' }]));
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await runPostImportBilling({ reportId: 'r1', now, claimedAt });
    expect(detectionMock.runDeletionDetection).toHaveBeenCalledWith({ engagementId: 'e1', proofReportId: 'r1', now, claimedAt });
    expect(reinsertionMock.runReinsertionCheck).toHaveBeenCalledWith({ reportId: 'r1', now, claimedAt });
  });

  beforeEach(() => vi.resetAllMocks());

  it.each([
    ['a baseline held for review', [{ negativeItemId: 'n1', bureau: 'experian', reason: 'baseline_report_under_review' }], 'retry'],
    ['other skips only', [{ negativeItemId: 'n1', bureau: 'experian', reason: 'still_present' }], undefined],
  ])('with %s billing is %s', async (_label, skipped, expected) => {
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1', engagementId: 'e1', reviewStatus: 'approved' }])).mockReturnValueOnce(queryChain([{ id: 'e1' }]));
    detectionMock.runDeletionDetection.mockResolvedValue({ result: 'ran', created: 0, plan: { charges: [], skipped } });
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await expect(runPostImportBilling({ reportId: 'p1', now })).resolves.toBe(expected);
    // A deferred check is expected, not a failure: nothing is logged as an error.
    expect(logMock.logServerEvent).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }));
  });

  it('logs a skipped item with no send date for staff, and does not retry it', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1', engagementId: 'e1', reviewStatus: 'approved' }])).mockReturnValueOnce(queryChain([{ id: 'e1' }]));
    detectionMock.runDeletionDetection.mockResolvedValue({
      result: 'ran', created: 0,
      plan: { charges: [], skipped: [{ negativeItemId: 'n1', bureau: 'experian', reason: 'missing_send_date' }] },
    });
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await expect(runPostImportBilling({ reportId: 'p1', now })).resolves.toBeUndefined();
    expect(logMock.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({
      level: 'warn', event: 'post_import_billing_missing_send_date', resourceId: 'p1', metadata: { skippedItems: 1 },
    }));
  });

  it('keeps billing pending when an earlier rejection reason cannot be read', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1', engagementId: 'e1', reviewStatus: 'approved' }])).mockReturnValueOnce(queryChain([{ id: 'e1' }]));
    detectionMock.runDeletionDetection.mockResolvedValue({
      result: 'ran', created: 0,
      plan: { charges: [], skipped: [{ negativeItemId: 'n1', bureau: 'experian', reason: 'billing_evidence_unreadable' }] },
    });
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await expect(runPostImportBilling({ reportId: 'p1', now })).resolves.toBe('retry');
    expect(logMock.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({ level: 'warn', event: 'post_import_billing_evidence_unreadable', resourceId: 'p1' }));
  });

  it('logs both reasons when a baseline is held and a rejection reason cannot be read', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1', engagementId: 'e1', reviewStatus: 'approved' }])).mockReturnValueOnce(queryChain([{ id: 'e1' }]));
    detectionMock.runDeletionDetection.mockResolvedValue({
      result: 'ran', created: 0,
      plan: { charges: [], skipped: [
        { negativeItemId: 'n1', bureau: 'experian', reason: 'billing_evidence_unreadable' },
        { negativeItemId: 'n2', bureau: 'experian', reason: 'baseline_report_under_review' },
      ] },
    });
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await expect(runPostImportBilling({ reportId: 'p1', now })).resolves.toBe('retry');
    for (const event of ['post_import_billing_deferred', 'post_import_billing_evidence_unreadable']) {
      expect(logMock.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({ event }));
    }
  });

  it('logs the missing send date count and still defers when a baseline is also held for review', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1', engagementId: 'e1', reviewStatus: 'approved' }])).mockReturnValueOnce(queryChain([{ id: 'e1' }]));
    detectionMock.runDeletionDetection.mockResolvedValue({
      result: 'ran', created: 0,
      plan: { charges: [], skipped: [
        { negativeItemId: 'n1', bureau: 'experian', reason: 'missing_send_date' },
        { negativeItemId: 'n2', bureau: 'experian', reason: 'baseline_report_under_review' },
      ] },
    });
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await expect(runPostImportBilling({ reportId: 'p1', now })).resolves.toBe('retry');
    expect(logMock.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({
      event: 'post_import_billing_missing_send_date', metadata: { skippedItems: 1 },
    }));
  });

  it('resolves the active credit restoration engagement when the report has none', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ clientId: 'c1', engagementId: null, reviewStatus: 'approved' }]))
      .mockReturnValueOnce(queryChain([{ id: 'e1' }]));
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await runPostImportBilling({ reportId: 'r1', now });
    expect(detectionMock.runDeletionDetection).toHaveBeenCalledWith({ engagementId: 'e1', proofReportId: 'r1', now });
  });

  it('never bills a stamped engagement that is no longer active: it falls back to the one active restoration engagement', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ clientId: 'c1', engagementId: 'e-old', reviewStatus: 'approved' }]))
      .mockReturnValueOnce(queryChain([])) // the stamped engagement was cancelled
      .mockReturnValueOnce(queryChain([{ id: 'e-new' }]));
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await runPostImportBilling({ reportId: 'r1', now });
    expect(detectionMock.runDeletionDetection).toHaveBeenCalledTimes(1);
    expect(detectionMock.runDeletionDetection).toHaveBeenCalledWith({ engagementId: 'e-new', proofReportId: 'r1', now });
    expect(logMock.logServerEvent).toHaveBeenCalledWith({
      level: 'warn',
      event: 'stamp_inactive_fallback',
      resourceType: 'credit_report',
      resourceId: 'r1',
      metadata: { stampedEngagementId: 'e-old' },
    });
  });

  it('does not log a stamp fallback when the stamped engagement is still active', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ clientId: 'c1', engagementId: 'e1', reviewStatus: 'approved' }]))
      .mockReturnValueOnce(queryChain([{ id: 'e1' }]));
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await runPostImportBilling({ reportId: 'r1', now });
    expect(logMock.logServerEvent).not.toHaveBeenCalledWith(expect.objectContaining({ event: 'stamp_inactive_fallback' }));
  });

  it('skips detection when the stamped engagement is cancelled and no other active one resolves', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ clientId: 'c1', engagementId: 'e-old', reviewStatus: 'approved' }]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([]));
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await runPostImportBilling({ reportId: 'r1', now });
    expect(detectionMock.runDeletionDetection).not.toHaveBeenCalled();
    expect(logMock.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({ event: 'post_import_billing_engagement_unresolved' }));
    expect(reinsertionMock.runReinsertionCheck).toHaveBeenCalled();
  });

  it('runs the reinsertion check after detection', async () => {
    const order: string[] = [];
    detectionMock.runDeletionDetection.mockImplementation(async () => { order.push('detection'); });
    reinsertionMock.runReinsertionCheck.mockImplementation(async () => { order.push('reinsertion'); return { flagged: 0 }; });
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1', engagementId: 'e1', reviewStatus: 'approved' }])).mockReturnValueOnce(queryChain([{ id: 'e1' }]));
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await runPostImportBilling({ reportId: 'r1', now });
    expect(reinsertionMock.runReinsertionCheck).toHaveBeenCalledWith({ reportId: 'r1', now });
    expect(order).toEqual(['detection', 'reinsertion']);
  });

  it('logs and swallows a reinsertion check failure', async () => {
    reinsertionMock.runReinsertionCheck.mockRejectedValue(new Error('boom'));
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1', engagementId: 'e1', reviewStatus: 'approved' }])).mockReturnValueOnce(queryChain([{ id: 'e1' }]));
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await expect(runPostImportBilling({ reportId: 'r1', now })).resolves.toBe('retry');
    expect(logMock.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({ event: 'post_import_reinsertion_check_failed' }));
  });

  it('still runs the reinsertion check when detection fails', async () => {
    detectionMock.runDeletionDetection.mockRejectedValue(new Error('detect down'));
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1', engagementId: 'e1', reviewStatus: 'approved' }])).mockReturnValueOnce(queryChain([{ id: 'e1' }]));
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await expect(runPostImportBilling({ reportId: 'r1', now })).resolves.toBe('retry');
    expect(reinsertionMock.runReinsertionCheck).toHaveBeenCalledWith({ reportId: 'r1', now });
    expect(logMock.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({ event: 'post_import_billing_failed' }));
  });

  it('runs the reinsertion check even when no active engagement resolves', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ clientId: 'c1', engagementId: null, reviewStatus: 'approved' }]))
      .mockReturnValueOnce(queryChain([]));
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await runPostImportBilling({ reportId: 'r1', now });
    expect(detectionMock.runDeletionDetection).not.toHaveBeenCalled();
    expect(reinsertionMock.runReinsertionCheck).toHaveBeenCalledWith({ reportId: 'r1', now });
  });

  it('skips and logs when the client has more than one active engagement', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ clientId: 'c1', engagementId: null, reviewStatus: 'approved' }]))
      .mockReturnValueOnce(queryChain([{ id: 'e1' }, { id: 'e2' }]));
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await runPostImportBilling({ reportId: 'r1', now });
    expect(detectionMock.runDeletionDetection).not.toHaveBeenCalled();
    expect(logMock.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({ event: 'post_import_billing_engagement_unresolved' }));
  });

  it('skips and logs when the client has no active engagement', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ clientId: 'c1', engagementId: null, reviewStatus: 'approved' }]))
      .mockReturnValueOnce(queryChain([]));
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await runPostImportBilling({ reportId: 'r1', now });
    expect(detectionMock.runDeletionDetection).not.toHaveBeenCalled();
    expect(logMock.logServerEvent).toHaveBeenCalled();
  });

  it('does nothing for a report that is not approved', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1', engagementId: 'e1', reviewStatus: 'needs_review' }]));
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await runPostImportBilling({ reportId: 'r1', now });
    expect(detectionMock.runDeletionDetection).not.toHaveBeenCalled();
    expect(reinsertionMock.runReinsertionCheck).not.toHaveBeenCalled();
  });

  it('never throws', async () => {
    dbMock.select.mockImplementation(() => { throw new Error('db down'); });
    const { runPostImportBilling } = await import('@/lib/post-import-billing');
    await expect(runPostImportBilling({ reportId: 'r1', now })).resolves.toBe('retry');
  });
});
