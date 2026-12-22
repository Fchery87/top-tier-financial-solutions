import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { MarkAsSentDialog } from '@/components/workspace/disputes/MarkAsSentDialog';

const chooseMethod = (value = 'certified_mail') => fireEvent.change(screen.getByLabelText('Submission method'), { target: { value } });
const base = { id: 'dispute-1', bureau: 'experian', creditor_name: 'Acme Collections', target_recipient: 'bureau' };
const ok = () => new Response(JSON.stringify({ dispute: {} }), { status: 200 });
const sentBody = () => JSON.parse(String(vi.mocked(global.fetch).mock.calls[0][1]?.body));

describe('MarkAsSentDialog', () => {
  beforeEach(() => vi.stubGlobal('fetch', vi.fn(async () => ok())));

  it.each([
    ['a bureau dispute', 'bureau', 'experian'],
    ['a furnisher dispute', 'furnisher', 'Acme Collections'],
    ['a collector dispute', 'collector', 'Acme Collections'],
    ['a creditor dispute', 'creditor', 'Acme Collections'],
    ['a CFPB complaint', 'cfpb', 'CFPB'],
  ])('sends the actual recipient of %s', async (_label, target, recipient) => {
    const onSent = vi.fn();
    render(<MarkAsSentDialog dispute={{ ...base, target_recipient: target }} open onClose={vi.fn()} onSent={onSent} />);

    expect(screen.getByRole('dialog', { name: 'Mark as Sent' })).toBeInTheDocument();
    chooseMethod();
    fireEvent.change(screen.getByLabelText('Tracking number'), { target: { value: '9400-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm sent' }));

    await waitFor(() => expect(onSent).toHaveBeenCalled());
    expect(global.fetch).toHaveBeenCalledWith('/api/workspace/disputes/dispute-1', expect.objectContaining({ method: 'PUT' }));
    expect(sentBody()).toMatchObject({ status: 'sent', submissionRecipient: recipient, submissionMethod: 'certified_mail', trackingNumber: '9400-1' });
    expect(sentBody().sentAt).toBe(sentBody().submissionDate);
  });

  it('makes staff choose the submission method', () => {
    render(<MarkAsSentDialog dispute={base} open onClose={vi.fn()} onSent={vi.fn()} />);
    expect(screen.getByLabelText('Submission method')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Confirm sent' })).toBeDisabled();
    chooseMethod();
    expect(screen.getByRole('button', { name: 'Confirm sent' })).toBeEnabled();
  });

  it('starts the recipient empty, with Confirm disabled, when the creditor name cannot be read', () => {
    render(<MarkAsSentDialog dispute={{ ...base, creditor_name: null, target_recipient: 'collector' }} open onClose={vi.fn()} onSent={vi.fn()} />);
    chooseMethod();
    expect(screen.getByLabelText('Recipient')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Confirm sent' })).toBeDisabled();
  });

  it('leaves the recipient empty when the target is unknown', () => {
    render(<MarkAsSentDialog dispute={{ ...base, target_recipient: null }} open onClose={vi.fn()} onSent={vi.fn()} />);
    chooseMethod();
    expect(screen.getByLabelText('Recipient')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Confirm sent' })).toBeDisabled();
  });

  it('cannot be dismissed while saving, and can again after a failure', async () => {
    let finish: (response: Response) => void = () => {};
    vi.mocked(global.fetch).mockReturnValue(new Promise<Response>((resolve) => { finish = resolve; }));
    const onClose = vi.fn();
    render(<MarkAsSentDialog dispute={base} open onClose={onClose} onSent={vi.fn()} />);
    const dismiss = () => {
      fireEvent.keyDown(document, { key: 'Escape' });
      fireEvent.mouseDown(screen.getByRole('dialog').parentElement!);
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    };
    chooseMethod();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm sent' }));

    dismiss();
    expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(onClose).not.toHaveBeenCalled();

    finish(new Response(JSON.stringify({ error: 'no' }), { status: 500 }));
    await screen.findByRole('alert');
    // Dialog picks up the new onClose in an effect; let it run before pressing Escape.
    await act(async () => {});
    dismiss();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(4);
  });

  it('records an earlier send date', async () => {
    render(<MarkAsSentDialog dispute={base} open onClose={vi.fn()} onSent={vi.fn()} />);
    chooseMethod();
    fireEvent.change(screen.getByLabelText('Date sent'), { target: { value: '2026-10-05' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm sent' }));
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(sentBody().sentAt).toBe('2026-10-05T12:00:00.000Z');
  });

  it('shows the unmet CROA blockers of a 409 in readable form and stays open', async () => {
    vi.mocked(global.fetch).mockResolvedValue(new Response(JSON.stringify({
      error: 'Compliance Gate must pass before a dispute is sent',
      code: 'COMPLIANCE_GATE_BLOCKED',
      blocking_checks: ['service_agreement_signed', 'cancellation_window_complete'],
    }), { status: 409 }));
    const onClose = vi.fn();
    const onSent = vi.fn();
    render(<MarkAsSentDialog dispute={base} open onClose={onClose} onSent={onSent} />);
    chooseMethod();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm sent' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Compliance Gate must pass before a dispute is sent');
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Service agreement signed', 'Cancellation window complete']);
    expect(onSent).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
