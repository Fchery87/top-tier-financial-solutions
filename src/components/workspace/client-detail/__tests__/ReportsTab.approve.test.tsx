import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ReportsTab } from '@/components/workspace/client-detail/ReportsTab';
import type { CreditReport } from '@/components/workspace/client-detail/types';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));

const held = (review_counts: CreditReport['review_counts']): CreditReport => ({
  id: 'a', file_name: 'report.html', file_type: 'html', file_url: 'x', file_size: 1, bureau: null, report_date: null,
  parse_status: 'completed', parser_review_status: 'needs_review', uploaded_at: '2026-01-01T00:00:00.000Z', review_counts,
});

const reviewCalls = () => (global.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(([url]) => String(url).includes('/parser-review'));

describe('Approve parse confirmation', () => {
  beforeEach(() => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ reports: [], credit_audit_engagements: [], parser_review_status: 'approved' }))) as never;
  });

  const open = async (counts: CreditReport['review_counts']) => {
    render(<ReportsTab clientId="c1" creditReports={[held(counts)]} grid={null} />);
    await userEvent.click(screen.getByRole('button', { name: 'Approve parse' }));
    return screen.getByRole('dialog', { name: 'Approve this parse?' });
  };

  it('shows the counts and sends nothing until confirmed', async () => {
    const dialog = await open({ accounts: 117, items: 1 });
    expect(dialog).toHaveAccessibleDescription(/117 accounts and 1 negative item read from report\.html/);
    expect(reviewCalls()).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve parse' }));
    await waitFor(() => expect(reviewCalls()).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('cancels without approving', async () => {
    const dialog = await open({ accounts: 1, items: 0 });
    expect(dialog).toHaveAccessibleDescription(/1 account and 0 negative items/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(reviewCalls()).toHaveLength(0);
  });

  it('says so when the counts were never recorded', async () => {
    expect(await open(null)).toHaveAccessibleDescription(/counts were not recorded/i);
  });
});
