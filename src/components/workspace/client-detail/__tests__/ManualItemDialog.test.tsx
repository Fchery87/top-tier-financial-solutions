import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ManualItemDialog } from '@/components/workspace/client-detail/ManualItemDialog';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const onClose = vi.fn();
type Call = [string, RequestInit | undefined];
const calls = () => (global.fetch as ReturnType<typeof vi.fn>).mock.calls as unknown as Call[];
const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status });

function setup(respond: () => Response = () => json({ id: 'ni-9' }, 201)) {
  global.fetch = vi.fn(async () => respond()) as never;
  render(<ManualItemDialog open clientId="client-1" reportId="report-1" onClose={onClose} />);
}

async function fillRequired() {
  await userEvent.type(screen.getByLabelText(/^Creditor name/), 'Acme Collections');
  await userEvent.selectOptions(screen.getByLabelText(/^Item type/), 'collection');
  await userEvent.click(screen.getByLabelText('TransUnion'));
  await userEvent.type(screen.getByLabelText(/^Reason/), 'Visible on page 4 of the PDF');
}

describe('ManualItemDialog', () => {
  beforeEach(() => vi.clearAllMocks());

  it('keeps Add item disabled until creditor, type, a bureau and a reason are given', async () => {
    setup();
    const add = screen.getByRole('button', { name: 'Add item' });
    expect(add).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/^Creditor name/), 'Acme Collections');
    await userEvent.selectOptions(screen.getByLabelText(/^Item type/), 'collection');
    await userEvent.type(screen.getByLabelText(/^Reason/), 'Visible on page 4');
    expect(add).toBeDisabled();
    await userEvent.click(screen.getByLabelText('Equifax'));
    expect(add).toBeEnabled();
  });

  it('offers every item type from the enum', () => {
    setup();
    const options = Array.from((screen.getByLabelText(/^Item type/) as HTMLSelectElement).options).map((option) => option.value);
    expect(options).toEqual(expect.arrayContaining(['collection', 'charge_off', 'late_payment', 'other']));
  });

  it('posts the item with the amount in cents, then refreshes and closes', async () => {
    setup();
    await fillRequired();
    await userEvent.type(screen.getByLabelText(/^Balance/), '1250.5');
    await userEvent.type(screen.getByLabelText(/^Date of first delinquency/), '2021-02-03');
    await userEvent.click(screen.getByRole('button', { name: 'Add item' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls()[0][0]).toBe('/api/workspace/clients/client-1/negative-items');
    expect(JSON.parse(calls()[0][1]!.body as string)).toEqual({
      creditReportId: 'report-1', creditorName: 'Acme Collections', itemType: 'collection', amount: 125050,
      dateOfFirstDelinquency: '2021-02-03', onTransunion: true, onExperian: false, onEquifax: false,
      reason: 'Visible on page 4 of the PDF',
    });
    expect(refresh).toHaveBeenCalled();
  });

  it('omits the optional fields when they are empty', async () => {
    setup();
    await fillRequired();
    await userEvent.click(screen.getByRole('button', { name: 'Add item' }));
    await waitFor(() => expect(calls()).toHaveLength(1));
    const body = JSON.parse(calls()[0][1]!.body as string);
    expect(body).not.toHaveProperty('amount');
    expect(body).not.toHaveProperty('originalCreditor');
    expect(body).not.toHaveProperty('dateOfFirstDelinquency');
  });

  it('shows a server refusal in a described alert and stays open', async () => {
    setup(() => json({ error: 'Report not found', code: 'REPORT_NOT_FOUND' }, 404));
    await fillRequired();
    await userEvent.click(screen.getByRole('button', { name: 'Add item' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Report not found');
    expect(screen.getByLabelText(/^Reason/).getAttribute('aria-describedby')).toContain(alert.id);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('sends one request when Add item is pressed twice', async () => {
    let release: (response: Response) => void = () => {};
    global.fetch = vi.fn(() => new Promise<Response>((resolve) => { release = resolve; })) as never;
    render(<ManualItemDialog open clientId="client-1" reportId="report-1" onClose={onClose} />);
    await fillRequired();
    const add = screen.getByRole('button', { name: 'Add item' });
    await userEvent.click(add);
    await userEvent.click(add);
    expect(calls()).toHaveLength(1);
    release(json({ id: 'ni-9' }, 201));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it.each([['1.005', 'Use at most 2 decimal places'], ['-3', 'Enter a dollar amount'], ['99999999999', 'That amount is too large']])(
    'refuses a balance of %s with an error the input points at', async (dollars, message) => {
      setup();
      await fillRequired();
      await userEvent.type(screen.getByLabelText(/^Balance/), dollars);
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent(message);
      expect(screen.getByLabelText(/^Balance/)).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByLabelText(/^Balance/).getAttribute('aria-describedby')).toContain(alert.id);
      expect(screen.getByRole('button', { name: 'Add item' })).toBeDisabled();
    });

  it('converts 19.99 to 1999 cents exactly', async () => {
    setup();
    await fillRequired();
    await userEvent.type(screen.getByLabelText(/^Balance/), '19.99');
    await userEvent.click(screen.getByRole('button', { name: 'Add item' }));
    await waitFor(() => expect(calls()).toHaveLength(1));
    expect(JSON.parse(calls()[0][1]!.body as string).amount).toBe(1999);
  });

  it('tells staff what is missing, referenced from the disabled button', async () => {
    setup();
    const add = screen.getByRole('button', { name: 'Add item' });
    const hint = () => document.getElementById(add.getAttribute('aria-describedby')!);
    expect(hint()).toHaveTextContent('Enter the creditor name');
    await userEvent.type(screen.getByLabelText(/^Creditor name/), 'Acme');
    expect(hint()).toHaveTextContent('Choose an item type');
    await userEvent.selectOptions(screen.getByLabelText(/^Item type/), 'collection');
    expect(hint()).toHaveTextContent('Choose at least one bureau');
    await userEvent.click(screen.getByLabelText('TransUnion'));
    expect(hint()).toHaveTextContent('Enter a reason');
  });
});
