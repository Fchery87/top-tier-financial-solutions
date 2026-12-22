import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

const loaders = vi.hoisted(() => ({
  loadClientCore: vi.fn(),
  loadClientAccess: vi.fn(),
  loadClientCreditData: vi.fn(),
  loadClientTasks: vi.fn(),
  loadClientNotes: vi.fn(),
  loadAssignableStaff: vi.fn(),
  loadClientEditableIdentity: vi.fn(),
  loadOverviewChecklists: vi.fn(),
  loadClientFeed: vi.fn(),
  loadNextRoundSummary: vi.fn(),
  loadCanWriteDisputes: vi.fn(),
}));

class RedirectSignal extends Error {
  constructor(public readonly url: string) { super(`REDIRECT:${url}`); }
}
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => { throw new RedirectSignal(url); }),
  notFound: vi.fn(() => { throw new Error('NOT_FOUND'); }),
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock('@/lib/client-workspace/loaders', () => {
  class WorkspaceAccessError extends Error {
    readonly mfaEnrollmentRequired: boolean;
    constructor(options: { mfaEnrollmentRequired?: boolean } = {}) {
      super('denied');
      this.mfaEnrollmentRequired = options.mfaEnrollmentRequired ?? false;
    }
  }
  return { ...loaders, WorkspaceAccessError };
});
vi.mock('@/components/workspace/client-detail/BillingTab', () => ({ BillingTab: () => <div>billing-stub</div> }));

import OverviewPage from '@/app/workspace/clients/[id]/(tabs)/overview/page';
import ReportsPage from '@/app/workspace/clients/[id]/(tabs)/reports/page';
import DisputesPage from '@/app/workspace/clients/[id]/(tabs)/disputes/page';
import TasksPage from '@/app/workspace/clients/[id]/(tabs)/tasks/page';
import NotesPage from '@/app/workspace/clients/[id]/(tabs)/notes/page';
import BillingPage from '@/app/workspace/clients/[id]/(tabs)/billing/page';
import ClientIndex from '@/app/workspace/clients/[id]/page';
import { WorkspaceAccessError } from '@/lib/client-workspace/loaders';

const props = { params: Promise.resolve({ id: 'c-1' }) };

const core = {
  client: { id: 'c-1', user_id: null, lead_id: null, first_name: 'Ada', last_name: 'Lovelace', email: 'a@example.com', phone: null, status: 'active', notes: null, converted_at: null, created_at: '2026-01-01T00:00:00.000Z', user_name: null },
  readiness: null,
  credit_reports: [],
  latest_analysis: {
    id: 'a1', score_transunion: 612, score_experian: 640, score_equifax: 655, total_accounts: 3, open_accounts: 2, closed_accounts: 1,
    total_debt: 0, total_credit_limit: 0, utilization_percent: null, derogatory_count: 0, collections_count: 0, late_payment_count: 0,
    inquiry_count: 0, created_at: '2026-02-01T00:00:00.000Z', recommendations: [],
  },
  score_history: [],
};
const credit = { credit_accounts: [], negative_items: [], negative_items_count: 0, disputes: [], personal_info_disputes: [], inquiry_disputes: [] };

describe('client tab pages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loaders.loadClientCore.mockResolvedValue(core);
    loaders.loadClientCreditData.mockResolvedValue(credit);
    loaders.loadClientTasks.mockResolvedValue([]);
    loaders.loadClientNotes.mockResolvedValue([]);
    loaders.loadAssignableStaff.mockResolvedValue([]);
    loaders.loadClientEditableIdentity.mockResolvedValue(null);
    loaders.loadClientAccess.mockResolvedValue(true);
    loaders.loadNextRoundSummary.mockResolvedValue(null);
    loaders.loadClientFeed.mockResolvedValue({ entries: [{ id: 'note:1', at: '2026-12-01T10:00:00.000Z', kind: 'note', title: 'Called the client', detail: null, href: '/workspace/clients/c-1/notes' }], nextBefore: null });
    loaders.loadOverviewChecklists.mockResolvedValue({
      clientId: 'c-1', canAttest: false, canWrite: false, steps: [],
      gates: [{ engagementId: 'e1', serviceType: 'credit_restoration', checks: [{ key: 'fee_terms_disclosed', label: 'Fee terms disclosed', source: 'derived', passed: true, checked_at: null, notes: null }] }],
      documents: [{ key: 'government_id', label: 'Government ID', status: 'missing' }],
    });
  });

  it('overview shows the onboarding and required-documents checklists', async () => {
    render(await OverviewPage(props));
    expect(screen.getByText('Fee terms disclosed')).toBeInTheDocument();
    expect(screen.getByText('Missing')).toBeInTheDocument();
    expect(loaders.loadOverviewChecklists).toHaveBeenCalledWith('c-1');
  });

  it('overview shows the latest communications and links to the Messages tab', async () => {
    render(await OverviewPage(props));
    expect(loaders.loadClientFeed).toHaveBeenCalledWith('c-1', 5);
    expect(screen.getByText('Called the client')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View all' })).toHaveAttribute('href', '/workspace/clients/c-1/messages');
  });

  it('overview still renders when the communications fail to load', async () => {
    loaders.loadClientFeed.mockRejectedValue(new Error('down'));
    render(await OverviewPage(props));
    expect(screen.queryByText('Recent communications')).not.toBeInTheDocument();
    expect(screen.getByText('Fee terms disclosed')).toBeInTheDocument();
  });

  it('overview shows the fixture credit scores', async () => {
    render(await OverviewPage(props));
    expect(screen.getByText('Credit Scores')).toBeInTheDocument();
    expect(screen.getByText('612')).toBeInTheDocument();
    expect(screen.getByText('640')).toBeInTheDocument();
    expect(screen.getByText('655')).toBeInTheDocument();
  });

  it('disputes shows the client-wide next-round tray', async () => {
    loaders.loadNextRoundSummary.mockResolvedValue({ cycleId: 'cy-1', cycleNumber: 4, counts: { items: 3, letters: 2 }, items: [] });
    render(await DisputesPage(props));
    expect(loaders.loadNextRoundSummary).toHaveBeenCalledWith('c-1', null);
    expect(screen.getByRole('region', { name: 'Next round' })).toHaveTextContent('Round 4 · 3 items · 2 letters');
    expect(screen.getByRole('link', { name: 'Review and generate letters' })).toHaveAttribute('href', '/workspace/disputes/wizard?client=c-1&cycle=cy-1');
  });

  it('billing authorizes through the light access check, not the core loader', async () => {
    render(await BillingPage(props));
    expect(screen.getByText('billing-stub')).toBeInTheDocument();
    expect(loaders.loadClientAccess).toHaveBeenCalledWith('c-1', 'billing:client');
    expect(loaders.loadClientCore).not.toHaveBeenCalled();
  });

  it.each([
    ['overview', OverviewPage],
    ['reports', ReportsPage],
    ['disputes', DisputesPage],
    ['tasks', TasksPage],
    ['notes', NotesPage],
    ['billing', BillingPage],
  ] as const)('%s redirects to /workspace when a loader refuses access', async (_name, Page) => {
    for (const loader of Object.values(loaders)) loader.mockRejectedValue(new WorkspaceAccessError());
    await expect(Page(props)).rejects.toMatchObject({ url: '/workspace' });
  });

  it('redirects an MFA refusal to the enrollment page', async () => {
    loaders.loadClientCore.mockRejectedValue(new WorkspaceAccessError({ mfaEnrollmentRequired: true }));
    await expect(ReportsPage(props)).rejects.toMatchObject({ url: '/settings/security' });
  });

  it('sends a missing client back to the client list', async () => {
    loaders.loadClientCore.mockResolvedValue(null);
    await expect(OverviewPage(props)).rejects.toMatchObject({ url: '/workspace/clients' });
  });
});

describe('client tab page resilience', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loaders.loadClientCore.mockResolvedValue(core);
    loaders.loadClientCreditData.mockResolvedValue(credit);
    loaders.loadOverviewChecklists.mockRejectedValue(new Error('db down'));
  });

  it('overview still renders with empty lists when tasks and notes fail to load', async () => {
    loaders.loadClientTasks.mockRejectedValue(new WorkspaceAccessError());
    loaders.loadClientNotes.mockRejectedValue(new Error('db down'));
    render(await OverviewPage(props));
    expect(screen.getByText('612')).toBeInTheDocument();
    expect(screen.queryByText('Required documents')).not.toBeInTheDocument();
  });

  it('billing sends a missing client to the client list', async () => {
    loaders.loadClientAccess.mockResolvedValue(false);
    await expect(BillingPage(props)).rejects.toMatchObject({ url: '/workspace/clients' });
  });
});

describe('legacy ?tab= redirects', () => {
  it.each([
    ['progress', '/workspace/clients/c-1/scores'],
    ['billing', '/workspace/clients/c-1/billing'],
    ['documents', '/workspace/clients/c-1/documents'],
    ['scores', '/workspace/clients/c-1/scores'],
    ['messages', '/workspace/clients/c-1/messages'],
    ['tasks', '/workspace/clients/c-1/tasks'],
    ['notes', '/workspace/clients/c-1/notes'],
    ['reports', '/workspace/clients/c-1/reports'],
    ['disputes', '/workspace/clients/c-1/disputes'],
    ['overview', '/workspace/clients/c-1/overview'],
    ['bogus', '/workspace/clients/c-1/overview'],
    ['constructor', '/workspace/clients/c-1/overview'],
    [undefined, '/workspace/clients/c-1/overview'],
  ])('tab=%s goes to %s', async (tab, url) => {
    await expect(ClientIndex({ params: Promise.resolve({ id: 'c-1' }), searchParams: Promise.resolve({ tab }) })).rejects.toMatchObject({ url });
  });
});
