import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { FeeTermsPanel } from '@/components/workspace/client-detail/billing/FeeTermsPanel';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const draftTerms = { id: 't1', status: 'draft', clientAgreementId: null, prices: { deletion: { collection: 15000, other: 10000 } } };
const lockedTerms = { ...draftTerms, status: 'locked' };
const props = { clientId: 'client-1', engagementId: 'eng-1', onChanged: vi.fn() };

describe('FeeTermsPanel', () => {
  beforeEach(() => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as never;
    props.onChanged = vi.fn();
  });

  it('shows editable dollar inputs for draft terms and saves cents', async () => {
    render(<FeeTermsPanel {...props} terms={draftTerms as never} />);
    const input = screen.getByLabelText('Collection (per bureau)');
    expect(input).toHaveValue('150.00');
    await userEvent.clear(input);
    await userEvent.type(input, '175.50');
    await userEvent.click(screen.getByRole('button', { name: 'Save prices' }));
    await waitFor(() => expect(props.onChanged).toHaveBeenCalled());
    const [, init] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body as string).prices.deletion).toEqual({ collection: 17550, other: 10000 });
  });

  it('rejects an invalid amount without calling the server', async () => {
    render(<FeeTermsPanel {...props} terms={draftTerms as never} />);
    const input = screen.getByLabelText('Collection (per bureau)');
    await userEvent.clear(input);
    await userEvent.type(input, '12.345');
    await userEvent.click(screen.getByRole('button', { name: 'Save prices' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/dollar amount/i);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('shows locked terms read-only with a revise action', async () => {
    render(<FeeTermsPanel {...props} terms={lockedTerms as never} />);
    expect(screen.getByText(/Locked at signing/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByText('$150.00')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Revise prices (new agreement)' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(/superseded/);
    expect(dialog).toHaveTextContent(/blocked until the client signs the new agreement/);
    expect(global.fetch).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Supersede locked prices' }));
    await waitFor(() => expect(props.onChanged).toHaveBeenCalled());
    const [, init] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({ action: 'revise' });
  });

  it('does not revise when the confirmation is cancelled', async () => {
    render(<FeeTermsPanel {...props} terms={lockedTerms as never} />);
    await userEvent.click(screen.getByRole('button', { name: 'Revise prices (new agreement)' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('offers to create terms from the standard price list when none exist', async () => {
    render(<FeeTermsPanel {...props} terms={null} />);
    await userEvent.click(screen.getByRole('button', { name: 'Create from standard price list' }));
    await waitFor(() => expect(props.onChanged).toHaveBeenCalled());
  });
});
