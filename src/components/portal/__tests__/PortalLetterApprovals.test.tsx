import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import PortalLetterApprovals from '../PortalLetterApprovals';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const letter = (id: string, sent: boolean, status = 'pending', overrides: Record<string, unknown> = {}) => ({
  approval_id: null, dispute_id: id, bureau: 'experian', round: 1, status, sent,
  creditor_name: `Creditor ${id}`, letter_content: 'Letter text', letter_unreadable: false, created_at: null, approved_at: null, rejected_at: null,
  ...overrides,
});

function setup(letters: ReturnType<typeof letter>[]) {
  const fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify(url === '/api/portal/letters' ? { letters } : { success: true })));
  vi.stubGlobal('fetch', fetchMock);
  render(<PortalLetterApprovals />);
  return fetchMock;
}

/** Nothing on screen may say a client has to approve or review a letter. */
const demands = /need(s)? (your )?approval|approval is required|before they are (sent|submitted)|please (review|approve)/i;

describe('PortalLetterApprovals', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks for nothing about letters that were already sent', async () => {
    setup([letter('a', true), letter('b', true)]);
    await screen.findByText('Creditor a');
    expect(screen.getAllByText('Sent')).toHaveLength(2);
    expect(document.body.textContent).not.toMatch(demands);
    expect(document.body.textContent).not.toMatch(/approv|review/i);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('counts one draft in the singular and says approval is optional', async () => {
    setup([letter('a', false)]);
    expect(await screen.findByRole('button', { name: /1 letter not sent yet/ })).toBeInTheDocument();
    expect(screen.getByText(/approving is optional/i)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(demands);
  });

  it('records an optional approval for drafts only', async () => {
    const fetchMock = setup([letter('a', false), letter('b', true)]);
    expect(await screen.findByRole('button', { name: /1 letter not sent yet/ })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/full name/i), 'Test Client');
    await userEvent.click(screen.getByRole('button', { name: 'Approve letters not sent yet' }));
    await waitFor(() => {
      const posts = fetchMock.mock.calls.filter(([url]) => url === '/api/portal/letters/approve');
      expect(posts).toHaveLength(1);
      expect(JSON.parse((posts[0] as unknown as [string, RequestInit])[1].body as string).dispute_id).toBe('a');
    });
  });

  it('uses the plural for several drafts and keeps approved ones listed', async () => {
    setup([letter('a', false), letter('b', false), letter('c', false, 'approved')]);
    expect(await screen.findByRole('button', { name: /3 letters not sent yet/ })).toBeInTheDocument();
    expect(within(screen.getByRole('button', { name: /Creditor c/ })).getByText('Approved')).toBeInTheDocument();
  });
});

describe('PortalLetterApprovals after a send', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reloads the letters when one was sent in the meantime', async () => {
    let loads = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url !== '/api/portal/letters') return new Response(JSON.stringify({ error: 'This letter has already been sent or withdrawn, so it cannot be approved.' }), { status: 409 });
      loads += 1;
      return new Response(JSON.stringify({ letters: [letter('a', loads > 1)] }));
    }));
    render(<PortalLetterApprovals />);
    await userEvent.type(await screen.findByLabelText(/full name/i), 'Test Client');
    await userEvent.click(screen.getByRole('button', { name: 'Approve letters not sent yet' }));
    expect(await screen.findByText('Sent')).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith('This letter has already been sent or withdrawn, so it cannot be approved.');
  });

  it('opens a letter in a named dialog that takes focus and closes on Escape', async () => {
    setup([letter('a', true)]);
    const trigger = await screen.findByRole('button', { name: /Creditor a/ });
    await userEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'Dispute Letter Preview' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(dialog).toHaveTextContent('Letter text');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('shows a plain message and no approve button when all letters are unreadable', async () => {
    setup([letter('bad', false, 'pending', { letter_content: null, letter_unreadable: true })]);
    expect(await screen.findByText(/This letter can't be shown right now\. We've been notified\./i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /approve/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/full name/i)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Creditor bad/ }));
    const dialog = screen.getByRole('dialog', { name: 'Dispute Letter Preview' });
    expect(dialog).toHaveTextContent(/This letter can't be shown right now\. We've been notified\./i);
  });

  it('keeps good letters readable and approvable while skipping an unreadable letter', async () => {
    const fetchMock = setup([
      letter('bad', false, 'pending', { letter_content: null, letter_unreadable: true }),
      letter('good-1', false, 'pending'),
      letter('good-2', false, 'pending'),
    ]);
    expect(await screen.findByText('Creditor good-1')).toBeInTheDocument();
    expect(screen.getByText('Creditor good-2')).toBeInTheDocument();
    expect(screen.getByText(/This letter can't be shown right now\. We've been notified\./i)).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText(/full name/i), 'Test Client');
    await userEvent.click(screen.getByRole('button', { name: 'Approve letters not sent yet' }));
    await waitFor(() => {
      const posts = fetchMock.mock.calls.filter(([url]) => url === '/api/portal/letters/approve');
      expect(posts).toHaveLength(2);
      const ids = posts.map((call) => JSON.parse((call as unknown as [string, RequestInit])[1].body as string).dispute_id);
      expect(ids).toEqual(['good-1', 'good-2']);
    });
  });
});
