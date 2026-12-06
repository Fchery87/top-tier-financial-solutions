import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CorrectionDialog } from '@/components/workspace/client-detail/CorrectionDialog';
import { midlandAccount } from './item-action-fixtures';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const onClose = vi.fn();
type Call = [string, RequestInit | undefined];
const calls = () => (global.fetch as ReturnType<typeof vi.fn>).mock.calls as unknown as Call[];
const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status });

function setup(respond: () => Promise<Response> | Response = () => json({ id: 'c1' }, 201)) {
  global.fetch = vi.fn(async () => respond()) as never;
  render(<CorrectionDialog open clientId="client-1" reportId="report-1" account={midlandAccount} onClose={onClose} />);
}

const pick = (label: RegExp, value: string) => userEvent.selectOptions(screen.getByLabelText(label), value);

describe('CorrectionDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('offers the fields for the chosen record kind', async () => {
    setup();
    await pick(/^Record/, 'credit_account:tu-1');
    const names = () => screen.getAllByRole('option', { name: /.+/ }).map((option) => option.textContent);
    expect(names()).toEqual(expect.arrayContaining(['Account number', 'Balance', 'Date opened']));
    expect(names()).not.toContain('Item type');
    await pick(/^Record/, 'negative_item:ni-1');
    expect(names()).toEqual(expect.arrayContaining(['Item type', 'Reported by TransUnion']));
    expect(names()).not.toContain('Date opened');
  });

  it('shows the current value and, when corrected, the original', async () => {
    setup();
    await pick(/^Field/, 'creditor_name');
    expect(screen.getByText(/Current value/)).toHaveTextContent('Midland Credit');
    expect(screen.getByText(/Parsed value/)).toHaveTextContent('MIDLND');
    await pick(/^Field/, 'balance');
    expect(screen.getByText(/Current value/)).toHaveTextContent('$500.00');
    expect(screen.queryByText(/Parsed value/)).toBeNull();
  });

  it('never shows or prefills the full account number', async () => {
    setup();
    await pick(/^Field/, 'account_number');
    expect(screen.getByText(/Current value/)).toHaveTextContent('****9876');
    expect(document.body.textContent).not.toMatch(/\d{8,}/);
    expect(screen.getByLabelText(/New value/)).toHaveValue('');
  });

  it('uses a date input, a checkbox, a select and a dollars number input by field', async () => {
    setup();
    await pick(/^Field/, 'date_opened');
    expect(screen.getByLabelText(/New value/)).toHaveAttribute('type', 'date');
    await pick(/^Field/, 'balance');
    expect(screen.getByLabelText(/New value/)).toHaveAttribute('type', 'number');
    expect(screen.getByLabelText(/New value/)).toHaveValue(500);
    await pick(/^Record/, 'negative_item:ni-1');
    await pick(/^Field/, 'item_type');
    expect(screen.getByLabelText(/New value/).tagName).toBe('SELECT');
    await pick(/^Field/, 'on_equifax');
    expect(screen.getByLabelText(/New value/)).toHaveAttribute('type', 'checkbox');
  });

  it('keeps Save disabled until the value changed, is valid and a reason is entered', async () => {
    setup();
    await pick(/^Field/, 'creditor_name');
    const save = screen.getByRole('button', { name: 'Save correction' });
    expect(save).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/Reason/), 'Name is wrong');
    expect(save).toBeDisabled();
    await userEvent.clear(screen.getByLabelText(/New value/));
    await userEvent.type(screen.getByLabelText(/New value/), 'Midland Funding');
    expect(save).toBeEnabled();
    await userEvent.clear(screen.getByLabelText(/Reason/));
    expect(save).toBeDisabled();
  });

  it('flags an invalid value with described error text', async () => {
    setup();
    await pick(/^Field/, 'date_opened');
    await userEvent.clear(screen.getByLabelText(/New value/));
    await userEvent.type(screen.getByLabelText(/Reason/), 'Why');
    expect(screen.getByRole('button', { name: 'Save correction' })).toBeDisabled();
    expect(screen.getByLabelText(/New value/)).toHaveAttribute('aria-invalid', 'true');
    const input = screen.getByLabelText(/New value/);
    const alert = screen.getByRole('alert');
    expect(input.getAttribute('aria-describedby')).toContain(alert.id);
  });

  it('posts a balance in cents with the target, then refreshes and closes', async () => {
    setup();
    await pick(/^Field/, 'balance');
    await userEvent.clear(screen.getByLabelText(/New value/));
    await userEvent.type(screen.getByLabelText(/New value/), '750.10');
    await userEvent.type(screen.getByLabelText(/Reason/), 'Report shows 750.10');
    await userEvent.click(screen.getByRole('button', { name: 'Save correction' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls()[0][0]).toBe('/api/workspace/clients/client-1/corrections');
    expect(JSON.parse(calls()[0][1]!.body as string)).toEqual({
      creditReportId: 'report-1', targetKind: 'credit_account', targetId: 'tu-1',
      field: 'balance', value: '75010', reason: 'Report shows 750.10',
    });
    expect(refresh).toHaveBeenCalled();
  });

  it('posts a boolean as true or false', async () => {
    setup();
    await pick(/^Record/, 'negative_item:ni-1');
    await pick(/^Field/, 'on_equifax');
    await userEvent.click(screen.getByLabelText(/New value/));
    await userEvent.type(screen.getByLabelText(/Reason/), 'Also on Equifax');
    await userEvent.click(screen.getByRole('button', { name: 'Save correction' }));
    await waitFor(() => expect(calls()).toHaveLength(1));
    expect(JSON.parse(calls()[0][1]!.body as string)).toMatchObject({ targetKind: 'negative_item', targetId: 'ni-1', field: 'on_equifax', value: 'true' });
  });

  it('shows a NO_CHANGE refusal inside the dialog and stays open', async () => {
    setup(() => json({ error: 'That is already the value shown', code: 'NO_CHANGE' }, 409));
    await pick(/^Field/, 'creditor_name');
    await userEvent.clear(screen.getByLabelText(/New value/));
    await userEvent.type(screen.getByLabelText(/New value/), 'Midland Funding');
    await userEvent.type(screen.getByLabelText(/Reason/), 'Because');
    await userEvent.click(screen.getByRole('button', { name: 'Save correction' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That is already the value shown');
    expect(onClose).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save correction' })).toBeEnabled();
  });

  it('sends one request when Save is pressed twice', async () => {
    let release: (response: Response) => void = () => {};
    setup(() => new Promise<Response>((resolve) => { release = resolve; }));
    await pick(/^Field/, 'creditor_name');
    await userEvent.clear(screen.getByLabelText(/New value/));
    await userEvent.type(screen.getByLabelText(/New value/), 'Midland Funding');
    await userEvent.type(screen.getByLabelText(/Reason/), 'Because');
    const save = screen.getByRole('button', { name: 'Save correction' });
    await userEvent.click(save);
    await userEvent.click(save);
    expect(calls()).toHaveLength(1);
    release(json({ id: 'c1' }, 201));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  async function typeBalance(amount: string) {
    await pick(/^Field/, 'balance');
    await userEvent.clear(screen.getByLabelText(/New value/));
    await userEvent.type(screen.getByLabelText(/New value/), amount);
    await userEvent.type(screen.getByLabelText(/Reason/), 'Per the report');
  }

  it.each([['19.99', '1999'], ['0.07', '7'], ['1250.5', '125050'], ['300', '30000']])('converts %s dollars to %s cents exactly', async (dollars, cents) => {
    setup();
    await typeBalance(dollars);
    await userEvent.click(screen.getByRole('button', { name: 'Save correction' }));
    await waitFor(() => expect(calls()).toHaveLength(1));
    expect(JSON.parse(calls()[0][1]!.body as string).value).toBe(cents);
  });

  it.each([
    ['1.005', 'Use at most 2 decimal places'],
    ['-5', 'Enter a dollar amount'],
    ['99999999999', 'That amount is too large'],
  ])('refuses a balance of %s with inline error text', async (dollars, message) => {
    setup();
    await typeBalance(dollars);
    expect(screen.getByRole('button', { name: 'Save correction' })).toBeDisabled();
    const input = screen.getByLabelText(/New value/);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(message);
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input.getAttribute('aria-describedby')).toContain(alert.id);
    expect(calls()).toHaveLength(0);
  });

  it('saves a valid account number', async () => {
    setup();
    await pick(/^Field/, 'account_number');
    await userEvent.type(screen.getByLabelText(/New value/), 'XXXX-4321');
    await userEvent.type(screen.getByLabelText(/Reason/), 'Matches the statement');
    await userEvent.click(screen.getByRole('button', { name: 'Save correction' }));
    await waitFor(() => expect(calls()).toHaveLength(1));
    expect(JSON.parse(calls()[0][1]!.body as string)).toMatchObject({ field: 'account_number', value: 'XXXX-4321' });
  });

  it('refuses an account number with characters outside digits, * and X', async () => {
    setup();
    await pick(/^Field/, 'account_number');
    await userEvent.type(screen.getByLabelText(/New value/), 'AB#12');
    await userEvent.type(screen.getByLabelText(/Reason/), 'Typo');
    expect(screen.getByRole('button', { name: 'Save correction' })).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('Use 4 to 30 digits');
  });

  it('says what is missing while Save is disabled and keeps the pending label visible', async () => {
    let release: (response: Response) => void = () => {};
    setup(() => new Promise<Response>((resolve) => { release = resolve; }));
    await pick(/^Field/, 'creditor_name');
    const save = screen.getByRole('button', { name: 'Save correction' });
    expect(save.getAttribute('aria-describedby')).toBeTruthy();
    expect(document.getElementById(save.getAttribute('aria-describedby')!)).toHaveTextContent('Change the value');
    await userEvent.clear(screen.getByLabelText(/New value/));
    await userEvent.type(screen.getByLabelText(/New value/), 'Midland Funding');
    expect(document.getElementById(save.getAttribute('aria-describedby')!)).toHaveTextContent('Enter a reason');
    await userEvent.type(screen.getByLabelText(/Reason/), 'Because');
    await userEvent.click(save);
    expect(await screen.findByRole('button', { name: /Saving/ })).toHaveAttribute('aria-busy', 'true');
    release(json({ id: 'c1' }, 201));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});
