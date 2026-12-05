import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DisputesTab } from '@/components/workspace/client-detail/DisputesTab';
import { TasksTab } from '@/components/workspace/client-detail/TasksTab';
import { OverviewTab } from '@/components/workspace/client-detail/OverviewTab';
import { HeldFindingsPanel } from '@/components/workspace/client-detail/HeldFindingsPanel';
import { AuditReportsPanel } from '@/components/workspace/client-detail/AuditReportsPanel';
import { ReportsTab } from '@/components/workspace/client-detail/ReportsTab';
import type { ClientDetail, NegativeItem } from '@/components/workspace/client-detail/types';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const ok = () => new Response('{}', { status: 200 });
const urls = () => (global.fetch as ReturnType<typeof vi.fn>).mock.calls.map(([url]) => String(url));

const client: ClientDetail = {
  id: 'c1', user_id: null, lead_id: null, first_name: 'Ada', last_name: 'Lovelace', email: 'a@example.com', phone: null,
  status: 'active', notes: null, converted_at: null, created_at: '2026-01-01T00:00:00.000Z', user_name: null,
};

describe('tab mutations refresh the route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = vi.fn(async () => ok()) as never;
  });

  it('TasksTab refreshes after adding a task', async () => {
    render(<TasksTab clientId="c1" tasks={[]} />);
    await userEvent.click(screen.getByRole('button', { name: /add task/i }));
    await userEvent.type(screen.getByPlaceholderText('Task title'), 'Call');
    await userEvent.click(screen.getAllByRole('button', { name: /add task/i }).at(-1)!);
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });

  it('TasksTab does not refresh when the add fails', async () => {
    global.fetch = vi.fn(async () => new Response('{}', { status: 500 })) as never;
    render(<TasksTab clientId="c1" tasks={[]} />);
    await userEvent.click(screen.getByRole('button', { name: /add task/i }));
    await userEvent.type(screen.getByPlaceholderText('Task title'), 'Call');
    await userEvent.click(screen.getAllByRole('button', { name: /add task/i }).at(-1)!);
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(refresh).not.toHaveBeenCalled();
  });

  it('DisputesTab refreshes after creating a dispute', async () => {
    const item = {
      id: 'n1', item_type: 'collection', creditor_name: 'Acme', original_creditor: null, amount: 100, date_reported: null, bureau: 'experian',
      risk_severity: 'high', recommended_action: null, dispute_reason: null, bureaus: ['experian'], on_experian: true,
    } as NegativeItem;
    global.fetch = vi.fn(async (url: string) => new Response(JSON.stringify(String(url).includes('held-findings') ? { findings: [] } : {}), { status: 200 })) as never;
    render(<DisputesTab clientId="c1" negativeItems={[item]} disputes={[]} />);
    await userEvent.click(screen.getByRole('button', { name: /^dispute$/i }));
    const reason = screen.getByLabelText('Reason Code') as HTMLSelectElement;
    await userEvent.selectOptions(reason, (reason.querySelectorAll('option')[1] as HTMLOptionElement).value);
    await userEvent.type(screen.getByPlaceholderText('Reason for dispute...'), 'Not mine');
    await userEvent.click(screen.getAllByRole('button', { name: /create dispute|submit|dispute/i }).at(-1)!);
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });

  it('OverviewTab refreshes after saving contact details', async () => {
    const view = render(<OverviewTab client={client} clientId="c1" latestAnalysis={null} readiness={null} scoreHistory={[]} negativeItemsCount={0} disputes={[]} creditReports={[]} clientNotes={[]} clientTasks={[]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const save = view.container.querySelector('button svg.lucide-save')!.closest('button')!;
    await userEvent.click(save);
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });

  it('OverviewTab resyncs its edit form when new server data arrives', async () => {
    const view = render(<OverviewTab client={client} clientId="c1" latestAnalysis={null} readiness={null} scoreHistory={[]} negativeItemsCount={0} disputes={[]} creditReports={[]} clientNotes={[]} clientTasks={[]} />);
    view.rerender(<OverviewTab client={{ ...client, first_name: 'Grace' }} clientId="c1" latestAnalysis={null} readiness={null} scoreHistory={[]} negativeItemsCount={0} disputes={[]} creditReports={[]} clientNotes={[]} clientTasks={[]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByDisplayValue('Grace')).toBeInTheDocument();
  });
});

describe('self-fetching panels reload when server data changes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('HeldFindingsPanel refetches when its reload token changes', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ findings: [] }))) as never;
    const view = render(<HeldFindingsPanel clientId="c1" reloadToken="a" />);
    await waitFor(() => expect(urls().filter((u) => u.includes('held-findings'))).toHaveLength(1));
    view.rerender(<HeldFindingsPanel clientId="c1" reloadToken="b" />);
    await waitFor(() => expect(urls().filter((u) => u.includes('held-findings'))).toHaveLength(2));
  });

  it('AuditReportsPanel refetches when its reload token changes', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ reports: [], credit_audit_engagements: [] }))) as never;
    const view = render(<AuditReportsPanel clientId="c1" reloadToken="a" />);
    await waitFor(() => expect(urls().filter((u) => u.includes('audit-reports'))).toHaveLength(1));
    view.rerender(<AuditReportsPanel clientId="c1" reloadToken="b" />);
    await waitFor(() => expect(urls().filter((u) => u.includes('audit-reports'))).toHaveLength(2));
  });

  it('ReportsTab reloads saved audit reports when a parse review changes the report list', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ reports: [], credit_audit_engagements: [] }))) as never;
    const base = { id: 'r1', file_name: 'a.html', file_type: 'html', file_url: 'x', file_size: 1, bureau: null, report_date: null, parse_status: 'completed', uploaded_at: null };
    const view = render(<ReportsTab clientId="c1" creditReports={[{ ...base, parser_review_status: 'needs_review' }]} creditAccounts={[]} />);
    await waitFor(() => expect(urls().filter((u) => u.includes('audit-reports'))).toHaveLength(1));
    view.rerender(<ReportsTab clientId="c1" creditReports={[{ ...base, parser_review_status: 'approved' }]} creditAccounts={[]} />);
    await waitFor(() => expect(urls().filter((u) => u.includes('audit-reports'))).toHaveLength(2));
  });
});
