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
      result.current.setSubmissionMethodsByLetter({ 'd-tu': 'certified_mail', 'd-ex': 'email' });
      result.current.setTrackingNumbersByLetter({ 'd-tu': 'TU-111', 'd-ex': 'EX-222' });
      result.current.setBulkSendDate('2026-10-05');
    });
    await act(() => result.current.handleBulkMarkAsSent());

    expect(bodies()).toEqual([
      expect.objectContaining({ url: '/api/workspace/disputes/d-tu', submissionMethod: 'certified_mail', trackingNumber: 'TU-111', submissionRecipient: 'transunion', sentAt: '2026-10-05T00:00:00.000Z' }),
      expect.objectContaining({ url: '/api/workspace/disputes/d-ex', submissionMethod: 'email', trackingNumber: 'EX-222', submissionRecipient: 'experian', sentAt: '2026-10-05T00:00:00.000Z' }),
    ]);
  });

  it('keeps two creditor letters under one bureau apart', async () => {
    const { result } = setup([letter('d-a', 'direct', 'Acme Collections'), letter('d-b', 'direct', 'Beta Recovery')], 'collector');
    act(() => {
      result.current.setSubmissionMethodsByLetter({ 'd-a': 'certified_mail', 'd-b': 'regular_mail' });
      result.current.setTrackingNumbersByLetter({ 'd-a': 'ACME-1' });
    });
    await act(() => result.current.handleBulkMarkAsSent());

    expect(bodies().map((body) => [body.submissionRecipient, body.submissionMethod, body.trackingNumber])).toEqual([
      ['Acme Collections', 'certified_mail', 'ACME-1'],
      ['Beta Recovery', 'regular_mail', null],
    ]);
  });

  it('sends nothing until every letter has a chosen method', async () => {
    const { result } = setup([letter('d-tu', 'transunion'), letter('d-ex', 'experian')]);
    act(() => { result.current.setSubmissionMethodsByLetter({ 'd-tu': 'email' }); });
    await act(() => result.current.handleBulkMarkAsSent());
    expect(global.fetch).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith('Choose a submission method for every letter.');
  });

  it('shows the unmet blockers of a 409', async () => {
    vi.mocked(global.fetch).mockResolvedValue(new Response(JSON.stringify({ error: 'Compliance Gate must pass before a dispute is sent', blocking_checks: ['service_agreement_signed'] }), { status: 409 }));
    const { result } = setup([letter('d-1', 'experian')]);
    act(() => { result.current.setSubmissionMethodsByLetter({ 'd-1': 'email' }); });
    await act(() => result.current.handleBulkMarkAsSent());
    expect(toastError).toHaveBeenCalledWith('Compliance Gate must pass before a dispute is sent: Service agreement signed');
  });

  it('skips letters already sent when the bulk send is retried', async () => {
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'nope' }), { status: 500 }))
      .mockResolvedValue(new Response('{}', { status: 200 }));
    const { result } = setup([letter('d-tu', 'transunion'), letter('d-ex', 'experian')]);
    act(() => { result.current.setSubmissionMethodsByLetter({ 'd-tu': 'email', 'd-ex': 'email' }); });
    await act(() => result.current.handleBulkMarkAsSent());
    await act(() => result.current.handleBulkMarkAsSent());

    expect(bodies().map((body) => body.url)).toEqual(['/api/workspace/disputes/d-tu', '/api/workspace/disputes/d-ex', '/api/workspace/disputes/d-ex']);
    expect(result.current.bulkSentSuccess).toBe(true);
  });
});

describe('useBulkDisputeSubmission sent letters', () => {
  it('reports the letters it has marked sent, including after a partial failure', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))
      .mockResolvedValue(new Response(JSON.stringify({ error: 'nope' }), { status: 500 })));
    const { result } = setup([letter('d-tu', 'transunion'), letter('d-ex', 'experian')]);
    act(() => { result.current.setSubmissionMethodsByLetter({ 'd-tu': 'email', 'd-ex': 'email' }); });
    await act(() => result.current.handleBulkMarkAsSent());

    expect([...result.current.sentLetterIds]).toEqual(['d-tu']);
  });
});
