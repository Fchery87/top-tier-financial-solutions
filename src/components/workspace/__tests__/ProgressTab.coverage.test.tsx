import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ProgressTab } from '@/components/workspace/ProgressTab';

afterEach(() => vi.unstubAllGlobals());

const report = (id: string) => ({ id, file_name: `${id}.html`, bureau: 'transunion', uploaded_at: '2026-01-01T12:00:00Z', report_date: null, parse_status: 'completed' });

it('never says "no changes" while a bureau could not be compared', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ comparison: {
    items_removed: [], items_removed_count: 0, items_added: [], items_added_count: 0, coverage_unknown: ['transunion'], unplaced_items: 0, ambiguous_items: 0, ambiguous_accounts: 0,
    score_changes: null, older_total_negative_items: 1, newer_total_negative_items: 1,
    summary: { is_improvement: false, net_items_removed: 0, has_wins: false },
  } })));
  render(<ProgressTab clientId="c1" creditReports={[report('a'), report('b')]} disputes={[]} scoreHistory={[]} />);
  expect(await screen.findByText(/^Not compared: TransUnion\./)).toBeInTheDocument();
  expect(screen.getByText('No changes found in the parts that could be compared.')).toBeInTheDocument();
  expect(screen.queryByText('No changes detected between reports.')).toBeNull();
});
