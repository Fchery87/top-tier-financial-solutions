import { beforeEach, describe, expect, it, vi } from 'vitest';

const redirectMock = vi.hoisted(() => vi.fn((path: string) => { throw new Error(`REDIRECT:${path}`); }));
const l = vi.hoisted(() => ({ access: vi.fn(), core: vi.fn(), grid: vi.fn(), comparison: vi.fn(), documents: vi.fn(), nextRound: vi.fn() }));

vi.mock('next/navigation', () => ({ redirect: redirectMock }));
vi.mock('@/lib/mfa', () => ({ MFA_ENROLLMENT_PATH: '/settings/security' }));
vi.mock('@/lib/client-workspace/loaders', () => {
  class WorkspaceAccessError extends Error {
    mfaEnrollmentRequired: boolean;
    constructor(o: { mfaEnrollmentRequired?: boolean } = {}) { super('denied'); this.mfaEnrollmentRequired = o.mfaEnrollmentRequired ?? false; }
  }
  return { WorkspaceAccessError, loadClientAccess: l.access, loadClientCore: l.core, loadClientDocuments: l.documents, loadNextRoundSummary: l.nextRound };
});
vi.mock('@/lib/report-view/bureau-grid', () => ({ loadBureauGrid: l.grid }));
vi.mock('@/lib/report-view/report-comparison-loader', () => ({ loadGridComparison: l.comparison }));
vi.mock('@/components/workspace/client-detail/ReportsTab', () => ({ ReportsTab: () => null }));

import { WorkspaceAccessError } from '@/lib/client-workspace/loaders';
import ReportsPage from '@/app/workspace/clients/[id]/(tabs)/reports/page';

const params = Promise.resolve({ id: 'c1' });
const report = (id: string, parse_status = 'completed') => ({ id, file_name: `${id}.html`, file_size: 1, parse_status, uploaded_at: null });
const summary = { negativesByBureau: { transunion: 0, experian: 0, equifax: 0 }, disputed: 0, deleted: 0, inNextRound: 0 };
const render = async (query: Record<string, string> = {}) =>
  (await ReportsPage({ params, searchParams: Promise.resolve(query) })) as unknown as { props: Record<string, unknown> };

beforeEach(() => {
  vi.clearAllMocks();
  l.access.mockResolvedValue(true);
  l.core.mockResolvedValue({ credit_reports: [report('pending', 'pending'), report('newest'), report('older')] });
  l.grid.mockResolvedValue({ accounts: [], summary });
  l.comparison.mockResolvedValue({ status: 'no_previous' });
  l.documents.mockResolvedValue([]);
  l.nextRound.mockResolvedValue(null);
});

describe('reports page', () => {
  it('shows the newest completed report by default, gated by disputes:read, without a comparison', async () => {
    const element = await render();
    expect(l.access).toHaveBeenCalledWith('c1', 'disputes:read');
    expect(l.grid).toHaveBeenCalledWith('c1', 'newest');
    expect(l.comparison).not.toHaveBeenCalled();
    expect(element.props).toMatchObject({ clientId: 'c1', grid: { reportId: 'newest', accounts: [], summary }, comparison: null, compare: false });
  });

  it('reads ?report= and ?compare=1', async () => {
    const element = await render({ report: 'older', compare: '1' });
    expect(l.grid).toHaveBeenCalledWith('c1', 'older');
    expect(l.comparison).toHaveBeenCalledWith('c1', 'older');
    expect(element.props).toMatchObject({ grid: { reportId: 'older' }, comparison: { status: 'no_previous' }, compare: true });
  });

  it('ignores a ?report= that is not a completed report of the client', async () => {
    await render({ report: 'pending' });
    expect(l.grid).toHaveBeenCalledWith('c1', 'newest');
  });

  it('loads no grid when there is no completed report', async () => {
    l.core.mockResolvedValue({ credit_reports: [report('pending', 'pending')] });
    const element = await render();
    expect(l.access).not.toHaveBeenCalled();
    expect(element.props.grid).toBeNull();
  });

  it('redirects when disputes:read is refused', async () => {
    l.access.mockRejectedValue(new WorkspaceAccessError());
    await expect(render()).rejects.toThrow('REDIRECT:/workspace');
    expect(l.grid).not.toHaveBeenCalled();
  });

  it('loads the next round for the selected report and passes accepted documents only', async () => {
    const tray = { cycleId: 'cy-1', cycleNumber: 2, counts: { items: 1, letters: 1 }, items: [] };
    l.nextRound.mockResolvedValue(tray);
    l.documents.mockResolvedValue([
      { id: 'd-ok', fileName: 'id.png', documentType: 'government_id', reviewStatus: 'accepted', storageKey: 'secret/key', uploadedById: 'u-1' },
      { id: 'd-pending', fileName: 'bill.pdf', documentType: 'utility_bill', reviewStatus: 'pending' },
    ]);
    const element = await render({ report: 'older' });
    expect(l.nextRound).toHaveBeenCalledWith('c1', 'older');
    expect(element.props.nextRound).toEqual(tray);
    expect(element.props.evidenceDocuments).toEqual([{ id: 'd-ok', fileName: 'id.png', documentType: 'government_id', reviewStatus: 'accepted' }]);
  });

  it('loads the client-wide next round when there is no completed report', async () => {
    l.core.mockResolvedValue({ credit_reports: [report('pending', 'pending')] });
    const element = await render();
    expect(l.nextRound).toHaveBeenCalledWith('c1', null);
    expect(l.documents).not.toHaveBeenCalled();
    expect(element.props.evidenceDocuments).toEqual([]);
  });

  it('redirects to the client list for a missing client', async () => {
    l.core.mockResolvedValue(null);
    await expect(render()).rejects.toThrow('REDIRECT:/workspace/clients');
  });
});
