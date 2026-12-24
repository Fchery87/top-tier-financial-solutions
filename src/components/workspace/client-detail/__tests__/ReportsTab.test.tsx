import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { ReportsTab } from '@/components/workspace/client-detail/ReportsTab';
import type { CreditReport } from '@/components/workspace/client-detail/types';
import type { ReportGrid } from '@/components/workspace/client-detail/report-grid/BureauGridSection';
import type { GridComparison } from '@/lib/report-comparison';
import type { NextRoundSummary } from '@/lib/next-round';
import type { EvidenceDocumentOption } from '@/components/workspace/client-detail/DisputeThisPanel';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const refresh = vi.hoisted(() => vi.fn());
const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }));

const report = (id: string, review: string | null): CreditReport => ({
  id, file_name: `${id}.html`, file_type: 'html', file_url: 'x', file_size: 1, bureau: null, report_date: null,
  parse_status: 'completed', parser_review_status: review, uploaded_at: '2026-01-01T00:00:00.000Z',
});

type Call = [string, RequestInit | undefined];
const calls = () => (global.fetch as ReturnType<typeof vi.fn>).mock.calls as unknown as Call[];
const reviewCalls = () => calls().filter(([url]) => url.includes('/parser-review'));

function setup(
  reports: CreditReport[],
  respond?: (url: string) => Response | undefined,
  view: { grid?: ReportGrid | null; comparison?: GridComparison | null; compare?: boolean; nextRound?: NextRoundSummary | null; evidenceDocuments?: EvidenceDocumentOption[] } = {},
) {
  global.fetch = vi.fn(async (url: string) => {
    return respond?.(url)
      ?? (url.includes('/audit-reports')
        ? new Response(JSON.stringify({ reports: [], credit_audit_engagements: [] }), { status: 200 })
        : new Response(JSON.stringify({ parser_review_status: 'approved' }), { status: 200 }));
  }) as never;
  render(<ReportsTab clientId="c1" creditReports={reports} grid={view.grid ?? null} comparison={view.comparison} compare={view.compare} nextRound={view.nextRound} evidenceDocuments={view.evidenceDocuments} />);
  return { refresh };
}

describe('ReportsTab parser review', () => {
  it('offers recovery for interrupted work, with truthful feedback when billing remains pending', async () => {
    setup([{ ...report('r', 'approved'), retry_work: 'billing' }, { ...report('s', 'approved'), parse_status: 'processing', retry_work: 'approval' }],
      url => url.includes('/parser-review') ? Response.json({ parser_review_status: 'approved', billing_pending: true }) : undefined);
    expect(screen.getByRole('button', { name: 'Resume approval' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Retry billing checks' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/billing checks/i)));
    expect(refresh).toHaveBeenCalled();
  });
  it('says which earlier report the billing checks may be waiting on, and what to do', () => {
    setup([{ ...report('r', 'approved'), retry_work: 'billing', billing_waits_on: [{ file_name: 'march.html', rejected: true }, { file_name: 'april.html', rejected: false }] }]);
    expect(screen.getByText(/waiting on march\.html, whose last parse was rejected\. Re-analyze/)).toBeVisible();
    expect(screen.getByText(/waiting on april\.html, which needs review\. Approve it/)).toBeVisible();
  });

  beforeEach(() => vi.clearAllMocks());

  it('shows approve/reject only for needs_review reports', () => {
    setup([report('a', 'needs_review'), report('b', 'approved'), report('c', 'rejected'), report('d', null)]);
    expect(screen.getAllByRole('button', { name: 'Approve parse' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Reject parse' })).toHaveLength(1);
  });

  it('approves, toasts and refreshes', async () => {
    const { refresh: refreshed } = setup([report('a', 'needs_review')]);
    await userEvent.click(screen.getByRole('button', { name: 'Approve parse' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Approve parse' }));
    await waitFor(() => expect(refreshed).toHaveBeenCalled());
    expect(reviewCalls()[0][0]).toBe('/api/workspace/credit-reports/a/parser-review');
    expect(JSON.parse(reviewCalls()[0][1]!.body as string)).toEqual({ decision: 'approve' });
    expect(toast.success).toHaveBeenCalledWith('Report approved. Deletions were checked.');
  });

  it('explains that charges citing the report go to review before rejecting', async () => {
    const { refresh: refreshed } = setup([report('a', 'needs_review')]);
    await userEvent.click(screen.getByRole('button', { name: 'Reject parse' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(/charges that cite this report .* go to review/i);
    expect(reviewCalls()).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reject parse' }));
    await waitFor(() => expect(refreshed).toHaveBeenCalled());
    expect(JSON.parse(reviewCalls()[0][1]!.body as string)).toEqual({ decision: 'reject' });
  });

  it('shows the confirmed-charges refusal in the dialog', async () => {
    const { refresh: refreshed } = setup([report('a', 'needs_review')], (url) =>
      url.includes('/parser-review') ? new Response(JSON.stringify({ code: 'CHARGES_CONFIRMED', error: 'x' }), { status: 409 }) : undefined);
    await userEvent.click(screen.getByRole('button', { name: 'Reject parse' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Reject parse' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/verified or invoiced/i);
    expect(refreshed).not.toHaveBeenCalled();
  });
});

const summary = { negativesByBureau: { transunion: 1, experian: 0, equifax: 0 }, disputed: 0, deleted: 0, inNextRound: 0 };
const grid = (reportId: string): ReportGrid => ({
  reportId,
  summary,
  accounts: [{
    key: 'k1', creditorName: 'Midland Credit', unknownBureau: null, mismatchFields: [], negativeItems: [], findings: [],
    disputes: [], corrections: [], inNextRound: [], deletionCharges: [],
    bureaus: { transunion: { rowId: 'tu1', accountNumberMasked: '****1234', status: 'Open', balanceCents: 100, dateOpened: '2020-01-01', dateOfFirstDelinquency: null, pastDueCents: null, paymentHistory: null, corrected: [], values: {} } },
  }],
});

describe('ReportsTab bureau grid', () => {
  beforeEach(() => vi.clearAllMocks());

  it('keeps the report list and shows the grid for the selected report', () => {
    setup([report('a', 'approved'), report('b', 'approved')], undefined, { grid: grid('b') });
    expect(screen.getByText('a.html')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Details for Midland Credit' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Report' })).toHaveValue('b');
  });

  it('switches report and toggles the comparison through the URL', async () => {
    setup([report('a', 'approved'), report('b', 'approved')], undefined, { grid: grid('a') });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Report' }), 'b');
    expect(push).toHaveBeenLastCalledWith('/workspace/clients/c1/reports?report=b');
    await userEvent.click(screen.getByRole('button', { name: 'Compare with previous' }));
    expect(push).toHaveBeenLastCalledWith('/workspace/clients/c1/reports?report=a&compare=1');
  });

  it('shows the comparison when requested, and why it is refused', () => {
    setup([report('a', 'approved'), report('b', 'needs_review')], undefined, {
      grid: grid('a'), compare: true, comparison: { status: 'review_required', previousReportId: 'b' },
    });
    expect(screen.getByRole('button', { name: 'Hide comparison' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Comparison needs both reports approved')).toBeInTheDocument();
  });

  it('opens the correction, not-disputing and add-item dialogs from the grid actions', async () => {
    const withItem = grid('a');
    withItem.accounts[0].negativeItems = [{
      id: 'ni1', itemType: 'collection', bureaus: ['transunion'], disposition: 'disputable', source: 'parsed',
      corrected: [], values: {}, suggestedReasonCode: null,
    }];
    setup([report('a', 'approved')], undefined, { grid: withItem });
    await userEvent.click(screen.getByRole('button', { name: 'Add missing item' }));
    expect(screen.getByRole('dialog', { name: 'Add missing item' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Details for Midland Credit' }));
    const details = screen.getByRole('region', { name: 'Midland Credit details' });
    await userEvent.click(within(details).getByRole('button', { name: 'Correct' }));
    expect(screen.getByRole('dialog', { name: 'Correct Midland Credit' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(within(details).getByRole('button', { name: 'Not disputing' }));
    expect(screen.getByRole('dialog', { name: 'Not disputing Midland Credit' })).toBeInTheDocument();
  });

  it('opens the Dispute this panel from the grid with the accepted documents', async () => {
    const withItem = grid('a');
    withItem.accounts[0].negativeItems = [{
      id: 'ni1', itemType: 'collection', bureaus: ['transunion'], disposition: 'disputable', source: 'parsed',
      corrected: [], values: {}, suggestedReasonCode: 'verification_required',
    }];
    setup([report('a', 'approved')], undefined, {
      grid: withItem,
      evidenceDocuments: [{ id: 'doc-1', fileName: 'id.png', documentType: 'government_id', reviewStatus: 'accepted' }],
    });
    await userEvent.click(screen.getByRole('button', { name: 'Details for Midland Credit' }));
    await userEvent.click(within(screen.getByRole('region', { name: 'Midland Credit details' })).getByRole('button', { name: 'Dispute this' }));
    const dialog = screen.getByRole('dialog', { name: 'Dispute Midland Credit' });
    expect(within(dialog).getByRole('checkbox', { name: /^TransUnion/ })).toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: /id\.png/ })).toBeInTheDocument();
  });

  it('hides Dispute this when every item on the account is not disputing', async () => {
    const skipped = grid('a');
    skipped.accounts[0].negativeItems = [{
      id: 'ni1', itemType: 'collection', bureaus: ['transunion'], disposition: 'not_disputing', source: 'parsed',
      corrected: [], values: {}, suggestedReasonCode: null,
    }];
    setup([report('a', 'approved')], undefined, { grid: skipped });
    await userEvent.click(screen.getByRole('button', { name: 'Details for Midland Credit' }));
    const details = screen.getByRole('region', { name: 'Midland Credit details' });
    expect(within(details).queryByRole('button', { name: 'Dispute this' })).toBeNull();
    expect(within(details).getByRole('button', { name: 'Dispute again' })).toBeInTheDocument();
  });

  it("shows the next-round tray for the report's round", () => {
    setup([report('a', 'approved')], undefined, {
      grid: grid('a'),
      nextRound: { cycleId: 'cy-1', cycleNumber: 2, counts: { items: 1, letters: 1 }, items: [] },
    });
    expect(screen.getByRole('region', { name: 'Next round' })).toHaveTextContent('Round 2 · 1 item · 1 letter');
  });

  it('asks for an analyzed report when there is no grid', () => {
    setup([{ ...report('a', null), parse_status: 'pending' }]);
    expect(screen.getByText('Analyze a report to see its accounts by bureau.')).toBeInTheDocument();
  });
});

describe('ReportsTab annual disclosure', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([[false, true], [true, false]])('turns %s into %s for the report and refreshes', async (from, to) => {
    const { refresh: refreshed } = setup([{ ...report('a', 'approved'), is_annual_disclosure: from }]);
    const box = screen.getByRole('checkbox', { name: 'Free annual disclosure (a.html)' });
    expect(box).toHaveProperty('checked', from);
    await userEvent.click(box);
    await waitFor(() => expect(refreshed).toHaveBeenCalled());
    const [url, init] = calls().find(([, request]) => request?.method === 'PATCH')!;
    expect(url).toBe('/api/workspace/credit-reports/a');
    expect(JSON.parse(init!.body as string)).toEqual({ client_id: 'c1', is_annual_disclosure: to });
  });

  it('shows the refusal', async () => {
    const { refresh: refreshed } = setup([report('a', 'approved')], (url) =>
      url === '/api/workspace/credit-reports/a' ? new Response(JSON.stringify({ error: 'Credit report not found' }), { status: 404 }) : undefined);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Free annual disclosure (a.html)' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Credit report not found'));
    expect(refreshed).not.toHaveBeenCalled();
  });
});
