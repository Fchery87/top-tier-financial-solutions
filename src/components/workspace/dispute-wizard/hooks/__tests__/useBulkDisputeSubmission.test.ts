import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn() } }));

import { useBulkDisputeSubmission } from '../useBulkDisputeSubmission';
import type { Client, GeneratedLetter, TargetRecipient } from '../../types';

const letter = (id: string, bureau: string, creditorName = 'Acme Collections') => ({
  id, bureau, items: [{ kind: 'tradeline', creditorName }],
}) as unknown as GeneratedLetter;

function setup(letters: GeneratedLetter[], target: TargetRecipient = 'bureau') {
  return renderHook(() => useBulkDisputeSubmission({
    getSelectedClient: () => ({ id: 'client-1' }) as Client,
    getGeneratedLetters: () => letters,
    getTargetRecipient: () => target,
  }));
}
const bodies = () => vi.mocked(global.fetch).mock.calls.map(([url, init]) => ({ url, ...JSON.parse(String(init?.body)) }));

describe('useBulkDisputeSubmission', () => {
  beforeEach(() => {
    toastError.mockReset();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  });

  it('sends each bureau its own method, tracking number and recipient', async () => {
    const { result } = setup([letter('d-tu', 'transunion'), letter('d-ex', 'experian')]);
    act(() => {
      result.current.setSubmissionMethodsByBureau({ transunion: 'certified_mail', experian: 'email' });
      result.current.setTrackingNumbersByBureau({ transunion: 'TU-111', experian: 'EX-222' });
      result.current.setBulkSendDate('2026-10-05');
    });
    await act(() => result.current.handleBulkMarkAsSent());

    expect(bodies()).toEqual([
      expect.objectContaining({ url: '/api/workspace/disputes/d-tu', submissionMethod: 'certified_mail', trackingNumber: 'TU-111', submissionRecipient: 'transunion', sentAt: '2026-10-05T00:00:00.000Z' }),
      expect.objectContaining({ url: '/api/workspace/disputes/d-ex', submissionMethod: 'email', trackingNumber: 'EX-222', submissionRecipient: 'experian', sentAt: '2026-10-05T00:00:00.000Z' }),
    ]);
  });

  it('does not copy one bureau tracking number onto another', async () => {
    const { result } = setup([letter('d-tu', 'transunion'), letter('d-ex', 'experian')]);
    act(() => { result.current.setTrackingNumbersByBureau({ transunion: 'TU-111' }); });
    await act(() => result.current.handleBulkMarkAsSent());
    expect(bodies().map((body) => body.trackingNumber)).toEqual(['TU-111', null]);
  });

  it('names the creditor, not the recipient type, for a collector letter', async () => {
    const { result } = setup([letter('d-1', 'experian', 'Acme Collections')], 'collector');
    await act(() => result.current.handleBulkMarkAsSent());
    expect(bodies()[0].submissionRecipient).toBe('Acme Collections');
  });

  it('shows the unmet blockers of a 409', async () => {
    vi.mocked(global.fetch).mockResolvedValue(new Response(JSON.stringify({ error: 'Compliance Gate must pass before a dispute is sent', blocking_checks: ['service_agreement_signed'] }), { status: 409 }));
    const { result } = setup([letter('d-1', 'experian')]);
    await act(() => result.current.handleBulkMarkAsSent());
    expect(toastError).toHaveBeenCalledWith('Compliance Gate must pass before a dispute is sent: Service agreement signed');
  });
});
