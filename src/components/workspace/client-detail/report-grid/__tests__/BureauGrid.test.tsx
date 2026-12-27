import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { BureauGrid } from '@/components/workspace/client-detail/report-grid/BureauGrid';
import type { BureauCell, BureauGridAccount, GridSummary } from '@/lib/report-view/bureau-grid-model';
import type { GridComparison } from '@/lib/report-comparison';
import type { GridActionHandler } from '@/components/workspace/client-detail/report-grid/types';

const cell = (rowId: string, overrides: Partial<BureauCell> = {}): BureauCell => ({
  rowId, accountNumberMasked: '****1234', status: 'Open', balanceCents: 10000, dateOpened: '2020-03-01',
  dateOfFirstDelinquency: null, pastDueCents: null, paymentHistory: null, corrected: [], values: {}, ...overrides,
});

const account = (i: number, overrides: Partial<BureauGridAccount> = {}): BureauGridAccount => ({
  key: `k${i}`,
  creditorName: `Creditor ${String(i).padStart(3, '0')}`,
  bureaus: { transunion: cell(`tu${i}`), experian: cell(`ex${i}`), equifax: cell(`eq${i}`) },
  unknownBureau: null,
  mismatchFields: [],
  negativeItems: [],
  findings: [],
  disputes: [],
  corrections: [],
  inNextRound: [],
  deletionCharges: [],
  ...overrides,
});

/** The detailed account: Midland, collection, balances differ, a corrected creditor name, two rounds. */
const midland = (i: number) => account(i, {
  key: 'midland',
  creditorName: 'Midland Credit',
  bureaus: {
    transunion: cell('tu-m', {
      accountNumberMasked: '****9876', balanceCents: 50000, status: null,
      paymentHistory: { '2026-01': 'OK', '2026-02': '30' }, corrected: ['creditor_name'],
    }),
    experian: cell('ex-m', { accountNumberMasked: '****9876', balanceCents: 60000, paymentHistory: { '2026-01': 'OK', '2026-02': '60' } }),
  },
  mismatchFields: ['balance'],
  negativeItems: [{
    id: 'ni-m', itemType: 'collection', bureaus: ['transunion', 'experian'], disposition: 'disputable', source: 'parsed',
    corrected: [], values: {}, suggestedReasonCode: null,
  }],
  findings: [
    { kind: 'reaging', tier: 'interpretive', bureau: 'experian', text: 'The account may have been re-aged.' },
    { kind: 'cross_bureau_balance', tier: 'objective', bureau: null, text: 'The balance differs across bureaus.' },
  ],
  disputes: [
    { id: 'd1', negativeItemId: 'ni-m', bureau: 'transunion', round: 1, status: 'sent', outcome: 'verified' },
    { id: 'd2', negativeItemId: 'ni-m', bureau: 'transunion', round: 2, status: 'draft', outcome: null },
  ],
  corrections: [{
    targetKind: 'credit_account', targetId: 'tu-m', field: 'creditor_name', original: 'MIDLND', corrected: 'Midland Credit',
    by: 'Sam Staff', at: '2026-11-30T12:00:00.000Z', reason: 'Parser truncated the name',
  }],
});

const summary: GridSummary = { negativesByBureau: { transunion: 4, experian: 3, equifax: 1 }, disputed: 2, deleted: 1, inNextRound: 0 };

function grid(count = 130, midlandAt = 125) {
  return Array.from({ length: count }, (_, i) => (i === midlandAt ? midland(i) : account(i)));
}

function renderGrid(props: { accounts?: BureauGridAccount[]; comparison?: GridComparison | null; onAction?: GridActionHandler } = {}) {
  return render(
    <BureauGrid clientId="c1" reportId="r1" accounts={props.accounts ?? grid()} summary={summary}
      comparison={props.comparison ?? null} onAction={props.onAction} />,
  );
}

const rowToggles = () => screen.queryAllByRole('button', { name: /^Details for/ });
const row = (name: string) => screen.getByRole('button', { name: `Details for ${name}` }).closest('li') as HTMLElement;

describe('BureauGrid', () => {
  it('renders 60 rows at a time until all are shown', async () => {
    renderGrid();
    expect(rowToggles()).toHaveLength(60);
    await userEvent.click(screen.getByRole('button', { name: 'Show 60 more' }));
    expect(rowToggles()).toHaveLength(120);
    await userEvent.click(screen.getByRole('button', { name: 'Show 60 more' }));
    expect(rowToggles()).toHaveLength(130);
    expect(screen.queryByRole('button', { name: 'Show 60 more' })).toBeNull();
  });

  it('filters and searches before paging', async () => {
    renderGrid();
    await userEvent.type(screen.getByRole('searchbox', { name: /search/i }), 'midland');
    expect(rowToggles()).toHaveLength(1);
    expect(row('Midland Credit')).toBeTruthy();
    await userEvent.clear(screen.getByRole('searchbox', { name: /search/i }));
    await userEvent.click(screen.getByRole('button', { name: 'Negatives' }));
    expect(screen.getByRole('button', { name: 'Negatives' })).toHaveAttribute('aria-pressed', 'true');
    expect(rowToggles()).toHaveLength(1);
    expect(screen.getByText(/Showing 1 of 1 account/)).toBeInTheDocument();
  });

  it('resets to the first 60 rows when a filter changes', async () => {
    renderGrid();
    await userEvent.click(screen.getByRole('button', { name: 'Show 60 more' }));
    expect(rowToggles()).toHaveLength(120);
    await userEvent.type(screen.getByRole('searchbox', { name: /search/i }), 'Creditor');
    expect(rowToggles()).toHaveLength(60);
  });

  it('labels differing and corrected values in text, and missing values as Not reported', () => {
    renderGrid({ accounts: [midland(0), account(1)] });
    const midlandRow = row('Midland Credit');
    expect(within(midlandRow).getAllByText('differs')).toHaveLength(2);
    expect(within(midlandRow).getByText('corrected')).toHaveAttribute('title', expect.stringMatching(/creditor name/i));
    expect(within(midlandRow).getAllByText('Not reported').length).toBeGreaterThanOrEqual(2);
    expect(within(row('Creditor 001')).queryByText('differs')).toBeNull();
    expect(within(midlandRow).getByText('Collection')).toBeInTheDocument();
  });

  it('expands a row with payment history, findings, disputes by round and corrections', async () => {
    renderGrid({ accounts: [midland(0)] });
    const toggle = screen.getByRole('button', { name: 'Details for Midland Credit' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const details = document.getElementById(toggle.getAttribute('aria-controls') as string) as HTMLElement;
    expect(details).toBeVisible();

    const history = within(details).getByRole('table', { name: /payment history/i });
    expect(within(history).getAllByRole('columnheader').map((th) => th.textContent)).toEqual(['Period', 'TransUnion', 'Experian', 'Equifax']);
    expect(within(history).getByRole('row', { name: /2026-02 30 60/ })).toBeInTheDocument();

    const findings = within(details).getAllByTestId('finding').map((el) => el.textContent ?? '');
    expect(findings[0]).toMatch(/^Objective/);
    expect(findings[1]).toMatch(/^Interpretive/);
    expect(findings[1]).toMatch(/needs approval in Held Findings/);
    expect(findings[0]).not.toMatch(/Held Findings/);

    expect(within(details).getByText('Round 1')).toBeInTheDocument();
    expect(within(details).getByText('Round 2')).toBeInTheDocument();
    expect(details).toHaveTextContent(/TransUnion.*sent.*verified/);

    expect(details).toHaveTextContent('Was: MIDLND');
    expect(details).toHaveTextContent('Parser truncated the name');

    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  it('says a price is still to be chosen instead of showing an amount', async () => {
    const charge = (id: string, amountCents: number | null) => ({ id, bureau: 'experian', status: 'needs_review', amountCents });
    renderGrid({ accounts: [account(1, { deletionCharges: [charge('a', null), charge('b', 7500)] })] });
    await userEvent.click(rowToggles()[0]);
    expect(screen.getByText(/Deletion charge, Experian: price to be chosen/)).toBeInTheDocument();
    expect(screen.getByText(/Deletion charge, Experian: \$75\.00/)).toBeInTheDocument();
  });

  it('calls onAction with the action kind and account', async () => {
    const onAction = vi.fn<GridActionHandler>();
    const accounts = [midland(0)];
    renderGrid({ accounts, onAction });
    await userEvent.click(screen.getByRole('button', { name: 'Details for Midland Credit' }));
    const details = screen.getByRole('region', { name: 'Midland Credit details' });
    await userEvent.click(within(details).getByRole('button', { name: 'Dispute this' }));
    await userEvent.click(within(details).getByRole('button', { name: 'Correct' }));
    await userEvent.click(within(details).getByRole('button', { name: 'Not disputing' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add missing item' }));
    expect(onAction.mock.calls).toEqual([
      [{ kind: 'dispute', account: accounts[0] }],
      [{ kind: 'correct', account: accounts[0] }],
      [{ kind: 'not_disputing', account: accounts[0] }],
      [{ kind: 'add_item' }],
    ]);
  });

  it('offers only the row actions it is told to', async () => {
    const onAction = vi.fn<GridActionHandler>();
    render(
      <BureauGrid clientId="c1" reportId="r1" accounts={[midland(0)]} summary={summary} onAction={onAction} actions={['correct', 'not_disputing']} />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Details for Midland Credit' }));
    const details = screen.getByRole('region', { name: 'Midland Credit details' });
    expect(within(details).queryByRole('button', { name: 'Dispute this' })).toBeNull();
    expect(within(details).getByRole('button', { name: 'Correct' })).toBeInTheDocument();
    expect(within(details).getByRole('button', { name: 'Not disputing' })).toBeInTheDocument();
  });

  it('keeps the Not disputing label when only some items are not being disputed', async () => {
    const base = midland(0);
    const mixed = { ...base, negativeItems: [base.negativeItems[0], { ...base.negativeItems[0], id: 'ni-2', disposition: 'not_disputing' as const }] };
    renderGrid({ accounts: [mixed], onAction: vi.fn() });
    await userEvent.click(screen.getByRole('button', { name: 'Details for Midland Credit' }));
    const details = screen.getByRole('region', { name: 'Midland Credit details' });
    expect(within(details).getByRole('button', { name: 'Not disputing' })).toBeInTheDocument();
    expect(within(details).queryByRole('button', { name: 'Dispute again' })).toBeNull();
  });

  it('labels the disposition action Dispute again when every item is not being disputed', async () => {
    const base = midland(0);
    const notDisputing = { ...base, negativeItems: base.negativeItems.map((item) => ({ ...item, disposition: 'not_disputing' as const })) };
    renderGrid({ accounts: [notDisputing], onAction: vi.fn() });
    await userEvent.click(screen.getByRole('button', { name: 'Details for Midland Credit' }));
    const details = screen.getByRole('region', { name: 'Midland Credit details' });
    expect(within(details).getByRole('button', { name: 'Dispute again' })).toBeInTheDocument();
    expect(within(details).queryByRole('button', { name: 'Not disputing' })).toBeNull();
  });

  it('hides row actions when no handler is given', async () => {
    renderGrid({ accounts: [midland(0)] });
    await userEvent.click(screen.getByRole('button', { name: 'Details for Midland Credit' }));
    expect(screen.queryByRole('button', { name: 'Dispute this' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add missing item' })).toBeNull();
  });

  it('shows the summary counts', () => {
    renderGrid({ accounts: [account(0)] });
    const bar = screen.getByRole('region', { name: 'Report summary' });
    expect(bar).toHaveTextContent(/TransUnion\s*4/);
    expect(bar).toHaveTextContent(/Disputed\s*2/);
    expect(bar).toHaveTextContent(/Deleted\s*1/);
    expect(bar).toHaveTextContent(/In next round\s*0/);
  });

  it('shows comparison counts and badges rows by member ids', () => {
    const accounts = [midland(0), account(1), account(2)];
    renderGrid({
      accounts,
      comparison: {
        status: 'compared', previousReportId: 'r0', newCount: 1, removedCount: 2, changedCount: 1,
        newItemIds: [], changedItemIds: ['ni-m'], newAccountRowIds: ['ex2'], coverageUnknown: ['equifax'], unplacedItems: 1, ambiguousItems: 2, ambiguousAccounts: 0,
      },
    });
    expect(screen.getByRole('region', { name: 'Report summary' })).toHaveTextContent('1 new · 2 removed · 1 changed');
    expect(screen.getByText(/^Not compared: Equifax\./)).toBeInTheDocument();
    expect(screen.getByText(/1 negative item names no bureau/)).toBeInTheDocument();
    expect(within(row('Midland Credit')).getByText('Changed since previous')).toBeInTheDocument();
    expect(within(row('Creditor 002')).getByText('New since previous')).toBeInTheDocument();
    expect(within(row('Creditor 001')).queryByText(/since previous/)).toBeNull();
  });

  it('says when the comparison needs both reports approved', () => {
    renderGrid({ accounts: [account(0)], comparison: { status: 'review_required', previousReportId: 'r0' } });
    expect(screen.getByText('Comparison needs both reports approved')).toBeInTheDocument();
  });

  it('shows an empty state when nothing matches', async () => {
    renderGrid({ accounts: [account(0)] });
    await userEvent.type(screen.getByRole('searchbox', { name: /search/i }), 'zzz');
    expect(screen.getByText('No accounts match these filters.')).toBeInTheDocument();
  });
});
