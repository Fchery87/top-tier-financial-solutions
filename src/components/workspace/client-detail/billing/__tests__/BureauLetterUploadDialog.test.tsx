import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { BureauLetterUploadDialog } from '@/components/workspace/client-detail/billing/BureauLetterUploadDialog';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const disputes = [
  { id: 'd-1', bureau: 'experian', round: 1, status: 'sent', creditor_name: 'Midland Credit' },
  { id: 'd-2', bureau: 'experian', round: 1, status: 'sent', creditor_name: 'Midland Credit' },
  { id: 'd-3', bureau: 'equifax', round: 2, status: 'sent', creditor_name: 'LVNV Funding' },
];
const charged = { id: 'c-1', status: 'detected', disputeId: 'd-1', bureau: 'experian', creditorName: 'Midland Credit' };
const props = { clientId: 'client-1', engagementId: 'eng-1', onClose: vi.fn(), onChanged: vi.fn() };

describe('BureauLetterUploadDialog', () => {
  beforeEach(() => {
    props.onClose = vi.fn();
    props.onChanged = vi.fn();
    global.fetch = vi.fn(async (url: string) => (String(url).endsWith('/client-1')
      ? new Response(JSON.stringify({ disputes }), { status: 200 })
      : new Response(JSON.stringify({ created: 1, needsReview: 0, skipped: [] }), { status: 201 }))) as never;
  });

  it('matches already-charged disputes by dispute id, so a same-creditor sibling stays selectable', async () => {
    render(<BureauLetterUploadDialog {...props} charges={[charged] as never} />);
    expect(await screen.findByRole('checkbox', { name: /Midland Credit, Experian/ })).toBeInTheDocument();
    expect(screen.getAllByRole('checkbox', { name: /Midland Credit/ })).toHaveLength(1);
    expect(screen.getByRole('checkbox', { name: /LVNV Funding/ })).toBeInTheDocument();
  });

  it('groups by round and keeps Upload disabled until a file and an item are chosen', async () => {
    render(<BureauLetterUploadDialog {...props} charges={[]} />);
    await screen.findByText('Round 2');
    const upload = screen.getByRole('button', { name: 'Upload letter' });
    expect(upload).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: /LVNV Funding/ }));
    expect(upload).toBeDisabled();
    const dialog = screen.getByRole('dialog');
    await userEvent.upload(within(dialog).getByLabelText(/Letter file/), new File(['x'], 'letter.pdf', { type: 'application/pdf' }));
    expect(upload).toBeEnabled();
  });

  it('posts multipart with the engagement and selected dispute ids', async () => {
    render(<BureauLetterUploadDialog {...props} charges={[]} />);
    await userEvent.click(await screen.findByRole('checkbox', { name: /LVNV Funding/ }));
    await userEvent.upload(screen.getByLabelText(/Letter file/), new File(['x'], 'letter.pdf', { type: 'application/pdf' }));
    await userEvent.click(screen.getByRole('button', { name: 'Upload letter' }));
    await waitFor(() => expect(props.onChanged).toHaveBeenCalled());
    const call = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.find(([url]) => String(url).endsWith('/letter')) as unknown as [string, RequestInit];
    const form = call[1].body as FormData;
    expect(form.get('engagementId')).toBe('eng-1');
    expect(JSON.parse(form.get('items') as string)).toEqual([{ disputeId: 'd-3' }]);
    expect(props.onClose).toHaveBeenCalled();
  });
});
