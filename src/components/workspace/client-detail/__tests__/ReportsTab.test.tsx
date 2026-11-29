import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { ReportsTab } from '@/components/workspace/client-detail/ReportsTab';
import type { CreditReport } from '@/components/workspace/client-detail/types';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const report = (id: string, review: string | null): CreditReport => ({
  id, file_name: `${id}.html`, file_type: 'html', file_url: 'x', file_size: 1, bureau: null, report_date: null,
  parse_status: 'completed', parser_review_status: review, uploaded_at: '2026-01-01T00:00:00.000Z',
});

type Call = [string, RequestInit | undefined];
const calls = () => (global.fetch as ReturnType<typeof vi.fn>).mock.calls as unknown as Call[];
const reviewCalls = () => calls().filter(([url]) => url.includes('/parser-review'));

function setup(reports: CreditReport[], respond?: (url: string) => Response | undefined) {
  global.fetch = vi.fn(async (url: string) => {
    return respond?.(url)
      ?? (url.includes('/audit-reports')
        ? new Response(JSON.stringify({ reports: [], credit_audit_engagements: [] }), { status: 200 })
        : new Response(JSON.stringify({ parser_review_status: 'approved' }), { status: 200 }));
  }) as never;
  render(<ReportsTab clientId="c1" creditReports={reports} creditAccounts={[]} />);
  return { onDataChanged: refresh };
}

describe('ReportsTab parser review', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows approve/reject only for needs_review reports', () => {
    setup([report('a', 'needs_review'), report('b', 'approved'), report('c', 'rejected'), report('d', null)]);
    expect(screen.getAllByRole('button', { name: 'Approve parse' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Reject parse' })).toHaveLength(1);
  });

  it('approves, toasts and refreshes', async () => {
    const { onDataChanged } = setup([report('a', 'needs_review')]);
    await userEvent.click(screen.getByRole('button', { name: 'Approve parse' }));
    await waitFor(() => expect(onDataChanged).toHaveBeenCalled());
    expect(reviewCalls()[0][0]).toBe('/api/workspace/credit-reports/a/parser-review');
    expect(JSON.parse(reviewCalls()[0][1]!.body as string)).toEqual({ decision: 'approve' });
    expect(toast.success).toHaveBeenCalledWith('Report approved. Deletions were checked.');
  });

  it('explains that charges citing the report go to review before rejecting', async () => {
    const { onDataChanged } = setup([report('a', 'needs_review')]);
    await userEvent.click(screen.getByRole('button', { name: 'Reject parse' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(/charges that cite this report .* go to review/i);
    expect(reviewCalls()).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reject parse' }));
    await waitFor(() => expect(onDataChanged).toHaveBeenCalled());
    expect(JSON.parse(reviewCalls()[0][1]!.body as string)).toEqual({ decision: 'reject' });
  });

  it('shows the confirmed-charges refusal in the dialog', async () => {
    const { onDataChanged } = setup([report('a', 'needs_review')], (url) =>
      url.includes('/parser-review') ? new Response(JSON.stringify({ code: 'CHARGES_CONFIRMED', error: 'x' }), { status: 409 }) : undefined);
    await userEvent.click(screen.getByRole('button', { name: 'Reject parse' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Reject parse' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/verified or invoiced/i);
    expect(onDataChanged).not.toHaveBeenCalled();
  });
});
