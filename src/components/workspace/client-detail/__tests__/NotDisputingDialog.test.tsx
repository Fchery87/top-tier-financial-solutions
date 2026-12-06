import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NotDisputingDialog } from '@/components/workspace/client-detail/NotDisputingDialog';
import type { BureauGridAccount } from '@/lib/report-view/bureau-grid-model';
import { midlandAccount } from './item-action-fixtures';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const onClose = vi.fn();
type Call = [string, RequestInit | undefined];
const calls = () => (global.fetch as ReturnType<typeof vi.fn>).mock.calls as unknown as Call[];
const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status });

function setup(account: BureauGridAccount = midlandAccount, respond: () => Response = () => json({ success: true }, 200)) {
  global.fetch = vi.fn(async () => respond()) as never;
  render(<NotDisputingDialog open clientId="client-1" account={account} onClose={onClose} />);
}

const notDisputing: BureauGridAccount = {
  ...midlandAccount,
  negativeItems: [{ ...midlandAccount.negativeItems[0], disposition: 'not_disputing' }],
};

describe('NotDisputingDialog', () => {
  beforeEach(() => vi.clearAllMocks());

  it('requires a reason before it can mark the item not disputing', async () => {
    setup();
    const save = screen.getByRole('button', { name: 'Mark not disputing' });
    expect(save).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/^Reason/), '   ');
    expect(save).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/^Reason/), 'Client confirmed the debt');
    expect(save).toBeEnabled();
  });

  it('points the disabled button at the missing reason', () => {
    setup();
    const save = screen.getByRole('button', { name: 'Mark not disputing' });
    expect(document.getElementById(save.getAttribute('aria-describedby')!)).toHaveTextContent('Enter a reason');
  });

  it('posts the disposition and reason, then refreshes and closes', async () => {
    setup();
    await userEvent.type(screen.getByLabelText(/^Reason/), 'Client confirmed the debt');
    await userEvent.click(screen.getByRole('button', { name: 'Mark not disputing' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls()[0][0]).toBe('/api/workspace/clients/client-1/negative-items/ni-1/disposition');
    expect(JSON.parse(calls()[0][1]!.body as string)).toEqual({ disposition: 'not_disputing', reason: 'Client confirmed the debt' });
    expect(refresh).toHaveBeenCalled();
  });

  it('offers Dispute again, with no reason, for an item that is not being disputed', async () => {
    setup(notDisputing);
    expect(screen.queryByLabelText(/^Reason/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Dispute again' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(JSON.parse(calls()[0][1]!.body as string)).toEqual({ disposition: 'disputable' });
    expect(refresh).toHaveBeenCalled();
  });

  it('lets staff pick which item when the account has several', async () => {
    const second = { ...midlandAccount.negativeItems[0], id: 'ni-2', itemType: 'charge_off' as const, bureaus: ['equifax' as const] };
    setup({ ...midlandAccount, negativeItems: [...midlandAccount.negativeItems, second] });
    await userEvent.selectOptions(screen.getByLabelText(/^Item/), 'ni-2');
    await userEvent.type(screen.getByLabelText(/^Reason/), 'Obsolete');
    await userEvent.click(screen.getByRole('button', { name: 'Mark not disputing' }));
    await waitFor(() => expect(calls()).toHaveLength(1));
    expect(calls()[0][0]).toContain('/negative-items/ni-2/disposition');
  });

  it('shows a refusal in an alert and stays open', async () => {
    setup(midlandAccount, () => json({ error: 'Item not found', code: 'NOT_FOUND' }, 404));
    await userEvent.type(screen.getByLabelText(/^Reason/), 'Because');
    await userEvent.click(screen.getByRole('button', { name: 'Mark not disputing' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Item not found');
    expect(onClose).not.toHaveBeenCalled();
  });
});
