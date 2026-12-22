import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('../HeldFindingsPanel', () => ({ HeldFindingsPanel: () => null }));

import { DisputesTab } from '../DisputesTab';
import type { NegativeItem } from '../types';

const item = { id: 'n1', creditor_name: 'Fake Bank', item_type: 'late_payment', risk_severity: 'high', bureau: 'transunion' } as NegativeItem;

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('DisputesTab quick form', () => {
  it('offers only the creditor for a goodwill letter and sends it there', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    render(<DisputesTab clientId="c1" negativeItems={[item]} disputes={[]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dispute' }));
    expect(screen.getByLabelText('Send To')).toHaveValue('bureau');

    fireEvent.change(screen.getByLabelText('Dispute Type'), { target: { value: 'goodwill' } });
    const sendTo = screen.getByLabelText('Send To') as HTMLSelectElement;
    expect([...sendTo.options].map(option => option.value)).toEqual(['furnisher']);

    const reason = screen.getByLabelText('Reason Code') as HTMLSelectElement;
    fireEvent.change(reason, { target: { value: reason.options[1].value } });
    fireEvent.change(screen.getByLabelText('Dispute Reason'), { target: { value: 'A courtesy, please.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Dispute' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({ disputeType: 'goodwill', targetRecipient: 'furnisher', methodology: 'goodwill' });
  });

  it('returns to the bureau when the type goes back to a standard dispute', () => {
    render(<DisputesTab clientId="c1" negativeItems={[item]} disputes={[]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dispute' }));
    fireEvent.change(screen.getByLabelText('Dispute Type'), { target: { value: 'direct_creditor' } });
    expect(screen.getByLabelText('Send To')).toHaveValue('furnisher');
    fireEvent.change(screen.getByLabelText('Dispute Type'), { target: { value: 'standard' } });
    expect(screen.getByLabelText('Send To')).toHaveValue('bureau');
  });
});
