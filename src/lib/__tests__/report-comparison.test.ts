import { describe, expect, it } from 'vitest';
import { compareReportData, gridComparisonFor, reviewReportPulls, type ReportData } from '@/lib/report-comparison';

const report = (id: string, parserReviewStatus: string | null) => ({ id, parserReviewStatus }) as ReportData['report'];
const item = (id: string, creditorName: string, extra: Record<string, unknown> = {}) => ({
  id, creditorName, itemType: 'collection', bureau: 'transunion', amount: 1000, riskSeverity: null,
  experianStatus: null, equifaxStatus: null, transunionStatus: 'open', ...extra,
}) as unknown as ReportData['negativeItems'][number];
const account = (id: string, creditorName: string, balance: number | null = 1000) =>
  ({ id, creditorName, accountType: 'collection', balance }) as unknown as ReportData['accounts'][number];

const older = (review: string | null = 'approved'): ReportData => ({
  report: report('old', review),
  negativeItems: [item('o1', 'Midland'), item('o2', 'Portfolio'), item('o3', 'Capital One')],
  accounts: [account('oa1', 'Midland'), account('oa2', 'Portfolio')],
});
const newer = (review: string | null = 'approved'): ReportData => ({
  report: report('new', review),
  negativeItems: [item('n2', 'Portfolio', { amount: 2000 }), item('n3', ' capital one '), item('n4', 'LVNV')],
  accounts: [account('na2', 'PORTFOLIO', 3000), account('na3', 'LVNV', null)],
});

describe('compareReportData', () => {
  it('lists removed and added items by creditor, type and bureau, and account key changes', () => {
    const result = compareReportData(older(), newer());
    expect(result.items_removed.map((entry) => entry.id)).toEqual(['o1']);
    expect(result.items_removed[0].risk_severity).toBe('medium');
    expect(result.items_added.map((entry) => entry.id)).toEqual(['n4']);
    expect(result.accounts_removed).toEqual(['midland|collection']);
    expect(result.accounts_added).toEqual(['lvnv|collection']);
    expect(result.debt_change).toBe(1000);
    expect(result.summary).toEqual({ is_improvement: false, net_items_removed: 0, has_wins: true });
  });
});

describe('reviewReportPulls', () => {
  it('refuses unless both pulls are parser-approved', () => {
    expect(reviewReportPulls(older('needs_review'), newer()).approved).toBe(false);
    expect(reviewReportPulls(older(), newer(null)).code).toBe('CREDIT_REPORT_PULL_REVIEW_REQUIRED');
    expect(reviewReportPulls({ negativeItems: [] }, newer()).approved).toBe(false);
    expect(reviewReportPulls(older(), newer()).approved).toBe(true);
  });
});

describe('gridComparisonFor', () => {
  it('returns review_required when the gate refuses', () => {
    expect(gridComparisonFor(older('rejected'), newer())).toEqual({ status: 'review_required', previousReportId: 'old' });
  });

  it('gives counts and the newer report ids to badge, not grid keys', () => {
    expect(gridComparisonFor(older(), newer())).toEqual({
      status: 'compared',
      previousReportId: 'old',
      newCount: 1,
      removedCount: 1,
      changedCount: 1,
      newItemIds: ['n4'],
      changedItemIds: ['n2'],
      newAccountRowIds: ['na3'],
    });
  });
});
