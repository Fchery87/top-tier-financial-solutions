import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DisputeThisPanel, type EvidenceDocumentOption } from '@/components/workspace/client-detail/DisputeThisPanel';
import { DISPUTE_REASON_CODES } from '@/lib/dispute-reason-codes';
import type { NextRoundSummary } from '@/lib/next-round';
import type { BureauGridAccount } from '@/lib/report-view/bureau-grid-model';
import { midlandAccount } from './item-action-fixtures';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const onClose = vi.fn();
type Call = [string, RequestInit | undefined];
const calls = () => (global.fetch as ReturnType<typeof vi.fn>).mock.calls as unknown as Call[];
const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status });
const sent = (index = 0) => JSON.parse(calls()[index][1]!.body as string);

/** Midland's collection is reported by all three bureaus; Experian has an open round 2 dispute. */
const account: BureauGridAccount = {
  ...midlandAccount,
  negativeItems: [{ ...midlandAccount.negativeItems[0], bureaus: ['transunion', 'experian', 'equifax'], suggestedReasonCode: 'balance_discrepancy' }],
  disputes: [
    { id: 'd-old', negativeItemId: 'ni-1', bureau: 'transunion', round: 1, status: 'resolved', outcome: 'verified' },
    { id: 'd-open', negativeItemId: 'ni-1', bureau: 'experian', round: 2, status: 'sent', outcome: null },
  ],
};

const documents: EvidenceDocumentOption[] = [
  { id: 'doc-ok', fileName: 'id-front.png', documentType: 'government_id', reviewStatus: 'accepted' },
  { id: 'doc-pending', fileName: 'bill.pdf', documentType: 'utility_bill', reviewStatus: 'pending' },
  { id: 'doc-rejected', fileName: 'blurry.jpg', documentType: 'government_id', reviewStatus: 'rejected' },
];

function setup(
  props: { account?: BureauGridAccount; round?: NextRoundSummary | null } = {},
  respond: (url: string, init?: RequestInit) => Response = () => json({ cycle_id: 'cy-1', added: ['transunion', 'equifax'], refused: [] }, 201),
) {
  global.fetch = vi.fn(async (url: string, init?: RequestInit) => respond(url, init)) as never;
  render(
    <DisputeThisPanel open clientId="c-1" account={props.account ?? account} documents={documents} round={props.round ?? null} onClose={onClose} />,
  );
}

const bureau = (name: string) => screen.getByRole('checkbox', { name: new RegExp(`^${name}`) });

describe('DisputeThisPanel', () => {
  beforeEach(() => vi.clearAllMocks());

  it('is a dialog for the account', () => {
    setup();
    expect(screen.getByRole('dialog', { name: 'Dispute Midland Credit' })).toBeInTheDocument();
  });

  it('pre-ticks the bureaus that report the item with no open dispute, and explains the one that has', () => {
    setup();
    expect(bureau('TransUnion')).toBeChecked();
    expect(bureau('Equifax')).toBeChecked();
    const experian = bureau('Experian');
    expect(experian).not.toBeChecked();
    expect(experian).toBeDisabled();
    expect(document.getElementById(experian.getAttribute('aria-describedby')!)).toHaveTextContent('Open dispute (round 2)');
  });

  it('defaults the reason to the suggested one and lists every wizard reason', () => {
    setup();
    const reason = screen.getByLabelText('Reason') as HTMLSelectElement;
    expect(reason.value).toBe('balance_discrepancy');
    const codes = within(reason).getAllByRole('option').map((option) => (option as HTMLOptionElement).value).filter(Boolean);
    expect(codes).toEqual(DISPUTE_REASON_CODES.map((entry) => entry.code));
    expect(screen.getByText(/Suggested from the report/)).toHaveTextContent('Balance Discrepancy');
  });

  it('asks for a reason when the report suggests none', () => {
    setup({ account: { ...account, negativeItems: [{ ...account.negativeItems[0], suggestedReasonCode: null }] } });
    expect((screen.getByLabelText('Reason') as HTMLSelectElement).value).toBe('');
    const add = screen.getByRole('button', { name: 'Add to round' });
    expect(add).toBeDisabled();
    expect(document.getElementById(add.getAttribute('aria-describedby')!)).toHaveTextContent('Choose a reason');
  });

  it('offers accepted documents only', () => {
    setup();
    const group = screen.getByRole('group', { name: 'Supporting documents' });
    expect(within(group).getByRole('checkbox', { name: /id-front\.png/ })).not.toBeChecked();
    expect(within(group).queryByText(/bill\.pdf/)).toBeNull();
    expect(within(group).queryByText(/blurry\.jpg/)).toBeNull();
  });

  it('posts the chosen values in the route\'s snake_case shape, then refreshes and closes', async () => {
    setup();
    await userEvent.click(bureau('Equifax'));
    await userEvent.selectOptions(screen.getByLabelText('Reason'), 'wrong_balance');
    await userEvent.click(screen.getByRole('checkbox', { name: /id-front\.png/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Add to round' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls()[0][0]).toBe('/api/workspace/clients/c-1/next-round');
    expect(calls()[0][1]!.method).toBe('POST');
    expect(sent()).toEqual({
      negative_item_id: 'ni-1',
      bureaus: ['transunion'],
      reason_code: 'wrong_balance',
      reason_text: 'Reported amounts are incorrect',
      evidence_document_ids: ['doc-ok'],
    });
    expect(refresh).toHaveBeenCalled();
  });

  it('posts once on a double click', async () => {
    let release: (response: Response) => void = () => {};
    setup({}, () => new Promise<Response>((resolve) => { release = resolve; }) as never);
    const add = screen.getByRole('button', { name: 'Add to round' });
    await userEvent.dblClick(add);
    expect(calls()).toHaveLength(1);
    release(json({ cycle_id: 'cy-1', added: ['transunion'], refused: [] }, 201));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('lists each refused bureau with its message when nothing was added', async () => {
    setup({}, () => json({
      error: 'This item is already in the round for that bureau',
      code: 'ALREADY_IN_ROUND',
      refused: [{ bureau: 'transunion', code: 'ALREADY_IN_ROUND' }, { bureau: 'equifax', code: 'OPEN_DISPUTE' }],
    }, 409));
    await userEvent.click(screen.getByRole('button', { name: 'Add to round' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('TransUnion: This item is already in the round for that bureau');
    expect(alert).toHaveTextContent('Equifax: This item already has an open dispute with that bureau');
    expect(onClose).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('keeps the panel open to show bureaus refused on a partial add, and refreshes', async () => {
    setup({}, () => json({ cycle_id: 'cy-1', added: ['transunion'], refused: [{ bureau: 'equifax', code: 'OPEN_DISPUTE' }] }, 201));
    await userEvent.click(screen.getByRole('button', { name: 'Add to round' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Added for TransUnion.');
    expect(alert).toHaveTextContent('Equifax: This item already has an open dispute with that bureau');
    expect(refresh).toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows the server error for a refusal with no bureau list', async () => {
    setup({}, () => json({ error: 'This client has no active credit restoration engagement', code: 'NO_ENGAGEMENT' }, 409));
    await userEvent.click(screen.getByRole('button', { name: 'Add to round' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This client has no active credit restoration engagement');
    expect(screen.getByLabelText('Reason')).toHaveAttribute('aria-describedby', expect.stringContaining((await screen.findByRole('alert')).id));
  });

  it('for an item already in the round, keeps its reason and evidence and offers Remove from round', async () => {
    const inRound: BureauGridAccount = { ...account, inNextRound: [{ negativeItemId: 'ni-1', bureaus: ['transunion'] }] };
    const round: NextRoundSummary = {
      cycleId: 'cy-1', cycleNumber: 3, counts: { items: 1, letters: 1 },
      items: [{ negativeItemId: 'ni-1', bureaus: ['transunion'], reasonCode: 'metro2_violation', reasonText: 'Fails Metro 2', evidenceDocumentIds: ['doc-ok'] }],
    };
    setup({ account: inRound, round }, (url, init) => (init?.method === 'DELETE'
      ? json({ cycle_id: 'cy-1' }, 200)
      : json({ cycle_id: 'cy-1', added: ['equifax'], refused: [] }, 201)));

    const transunion = bureau('TransUnion');
    expect(transunion).toBeDisabled();
    expect(document.getElementById(transunion.getAttribute('aria-describedby')!)).toHaveTextContent('In round 3');
    expect(bureau('Equifax')).toBeChecked();
    expect(screen.queryByLabelText('Reason')).toBeNull();
    expect(screen.getByText(/keeps the reason and supporting documents/)).toHaveTextContent('Metro 2 Violation');

    await userEvent.click(screen.getByRole('button', { name: 'Add to round' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(sent()).toMatchObject({ negative_item_id: 'ni-1', bureaus: ['equifax'], reason_code: 'metro2_violation', reason_text: 'Fails Metro 2' });

    await userEvent.click(screen.getByRole('button', { name: 'Remove from round' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
    expect(calls()[1][1]!.method).toBe('DELETE');
    expect(sent(1)).toEqual({ negative_item_id: 'ni-1' });
  });

  it('does not offer a not-disputing item, and says why', () => {
    const mixed: BureauGridAccount = {
      ...account,
      negativeItems: [
        { ...account.negativeItems[0], id: 'ni-skip', itemType: 'late_payment', disposition: 'not_disputing' },
        account.negativeItems[0],
      ],
    };
    setup({ account: mixed });
    expect(screen.getByText(/marked not disputing/)).toHaveTextContent('Late Payment');
    expect(screen.queryByLabelText('Item')).toBeNull();
  });

  it('lets staff pick among several disputable items', async () => {
    const two: BureauGridAccount = {
      ...account,
      negativeItems: [account.negativeItems[0], { ...account.negativeItems[0], id: 'ni-2', itemType: 'charge_off', bureaus: ['equifax'], suggestedReasonCode: null }],
    };
    setup({ account: two });
    await userEvent.selectOptions(screen.getByLabelText('Item'), 'ni-2');
    expect(screen.queryByRole('checkbox', { name: /^TransUnion/ })).toBeNull();
    expect(bureau('Equifax')).toBeChecked();
    expect((screen.getByLabelText('Reason') as HTMLSelectElement).value).toBe('');
  });
});
