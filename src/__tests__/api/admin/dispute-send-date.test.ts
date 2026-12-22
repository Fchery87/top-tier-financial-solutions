vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), transaction: vi.fn() }));
const submitMock = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'staff-1', email: 's@example.com' })) }));
vi.mock('@/lib/email-service', () => ({ triggerAutomation: vi.fn() }));
vi.mock('@/lib/dispute-evidence', async (importOriginal) => ({ ...(await importOriginal<object>()), findAwaitingClientConfirmation: vi.fn(async () => null) }));
vi.mock('@/lib/disputes/annual-disclosure', async (importOriginal) => ({ ...(await importOriginal<object>()), lockAnnualDisclosureForSend: vi.fn(async () => false) }));
vi.mock('@/lib/disputes/create-and-submit', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  submitDispute: submitMock,
  assertSubmissionAllowed: vi.fn(async () => ({ engagementId: 'eng-1' })),
}));

const tracking = { submissionMethod: 'certified_mail', submissionRecipient: 'experian' };
const sentAt = new Date('2026-09-01T12:00:00.000Z');
const dispute = {
  id: 'dispute-1', clientId: 'client-1', bureau: 'experian', round: 1, status: 'sent', outcome: null, sentAt,
  negativeItemId: null, creditorName: null, escalationHistory: null, responseDeadline: new Date('2026-10-16T12:00:00.000Z'),
};

let written: Record<string, unknown>;
const put = async (body: Record<string, unknown>) => {
  const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
  return PUT(
    new NextRequest('http://localhost/api/workspace/disputes/dispute-1', { method: 'PUT', body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: 'dispute-1' }) },
  );
};

beforeEach(() => {
  vi.resetAllMocks();
  written = {};
  dbMock.select.mockImplementation(() => queryChain([dispute]));
  dbMock.update.mockReturnValue(queryChain([]));
  dbMock.transaction.mockImplementation(async (run: (tx: typeof dbMock) => unknown) => run(dbMock));
  submitMock.mockImplementation(async (input: { beforeLocks: (tx: unknown) => Promise<void>; withinTransaction?: (tx: unknown) => Promise<void>; updateData: Record<string, unknown> }) => {
    await input.beforeLocks(dbMock);
    await input.withinTransaction?.(dbMock);
    written = input.updateData;
  });
});

describe('the send date of a sent dispute', () => {
  it('keeps its deadlines when an edit repeats the same send date', async () => {
    expect((await put({ ...tracking, status: 'sent', sentAt: sentAt.toISOString(), trackingNumber: 'T-1' })).status).toBe(200);
    expect(written).not.toHaveProperty('responseDeadline');
    expect(written).not.toHaveProperty('escalationReadyAt');
    expect(written.trackingNumber).toBe('T-1');
  });

  it('recalculates the deadlines when the send date really changes', async () => {
    expect((await put({ ...tracking, sentAt: '2026-09-03T12:00:00.000Z' })).status).toBe(200);
    expect(written.responseDeadline).toBeInstanceOf(Date);
  });

  // The Mark as Sent dialog stores today as the current time and an earlier day as noon UTC: only the day counts.
  it.each(['2026-09-01T18:30:00.000Z', '2026-09-02T02:00:00.000Z'])('keeps its deadlines for another time on the same day (%s)', async (value) => {
    expect((await put({ ...tracking, sentAt: value })).status).toBe(200);
    expect(written).not.toHaveProperty('responseDeadline');
    expect(written).not.toHaveProperty('escalationReadyAt');
  });

  it.each([[null], ['']])('cannot be cleared with %j', async (value) => {
    const response = await put({ ...tracking, submissionDate: sentAt.toISOString(), sentAt: value });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'The send date of a sent dispute cannot be cleared' });
    expect(submitMock).not.toHaveBeenCalled();
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  // The row read before the transaction may be stale: the dates are decided from the locked one.
  const staleRead = (read: object, locked: object) => {
    dbMock.select.mockReset();
    dbMock.select.mockReturnValueOnce(queryChain([{ ...dispute, ...read }])).mockImplementation(() => queryChain([{ ...dispute, ...locked }]));
  };

  it('recalculates when another request moved the send date since the dispute was read', async () => {
    staleRead({}, { sentAt: new Date('2026-09-05T12:00:00.000Z') });

    expect((await put({ ...tracking, sentAt: sentAt.toISOString() })).status).toBe(200);

    expect(written.responseDeadline).toEqual(new Date('2026-10-01T12:00:00.000Z'));
  });

  it('keeps the dates when another request already moved the dispute to this send day', async () => {
    staleRead({ sentAt: new Date('2026-09-05T12:00:00.000Z') }, {});

    expect((await put({ ...tracking, sentAt: sentAt.toISOString() })).status).toBe(200);

    expect(written).not.toHaveProperty('responseDeadline');
  });

  it.each([
    ['reason codes', { reasonCodes: ['not_mine'] }],
    ['a cleared send date', { ...tracking, sentAt: null, submissionDate: sentAt.toISOString() }],
    ['a draft status', { status: 'draft' }],
  ])('refuses %s written for a dispute that was sent after it was read', async (_label, body) => {
    staleRead({ sentAt: null, status: 'draft' }, {});
    const updates = vi.fn();
    dbMock.update.mockImplementation(() => { updates(); return queryChain([]); });

    const response = await put(body);

    expect(await response.clone().text()).toContain('DISPUTE_CHANGED');
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('DISPUTE_CHANGED');
    expect(updates).not.toHaveBeenCalled();
  });
});
