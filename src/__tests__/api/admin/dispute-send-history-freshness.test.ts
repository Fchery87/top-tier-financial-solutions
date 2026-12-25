vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { disputes, disputeOutcomes } from '@/db/schema';
import { gateRecordsFor } from '@/__tests__/fixtures/compliance-gate';

const state = vi.hoisted(() => ({
  currentDispute: null as Record<string, unknown> | null,
  sentDisputes: [] as Record<string, unknown>[],
  outcomes: [] as Record<string, unknown>[],
  updates: 0,
  order: [] as string[],
}));

const authMock = vi.hoisted(() => ({ api: { getSession: vi.fn() } }));
const getUserRoleMock = vi.hoisted(() => vi.fn());
const findAwaitingMock = vi.hoisted(() => vi.fn());
const recordFirstMock = vi.hoisted(() => vi.fn());
const gateMock = vi.hoisted(() => vi.fn());

function makeSelect(isTx: boolean) {
  return (fields?: Record<string, unknown>) => ({
    from: (table: unknown) => ({
      where: () => {
        if (table === disputes && fields && 'escalationHistory' in fields) {
          return {
            limit: () => ({
              for: async () => { state.order.push('dispute'); return state.currentDispute ? [state.currentDispute] : []; },
            }),
          };
        }
        if (table === disputes && isTx && !fields) {
          return Promise.resolve(state.sentDisputes);
        }
        if (table === disputeOutcomes) {
          return Promise.resolve(state.outcomes);
        }
        if (table === disputes) {
          return Object.assign(Promise.resolve(state.sentDisputes), {
            limit: async () => (state.currentDispute ? [state.currentDispute] : []),
          });
        }
        return Object.assign(Promise.resolve([]), {
          limit: async () => [{ id: 'eng-1', status: 'active', clientId: 'client-1', serviceType: 'credit_restoration' }],
          innerJoin: () => ({ where: () => Object.assign(Promise.resolve([]), { orderBy: () => ({ for: async () => [] }) }) }),
        });
      },
      innerJoin: () => ({ where: () => Object.assign(Promise.resolve([]), { orderBy: () => ({ for: async () => [] }) }) }),
    }),
  });
}

vi.mock('@/db/client', () => ({
  db: {
    select: (fields?: Record<string, unknown>) => makeSelect(false)(fields),
    update: () => ({
      set: () => ({
        where: async () => { state.updates += 1; },
      }),
    }),
    insert: () => ({ values: async () => undefined }),
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb({
      select: (fields?: Record<string, unknown>) => makeSelect(true)(fields),
      update: () => ({
        set: () => ({
          where: async () => { state.updates += 1; },
        }),
      }),
      insert: () => ({ values: async () => undefined }),
    }),
  },
}));

vi.mock('@/lib/disputes/history-lock', () => ({ lockClientDisputeHistory: async (_tx: unknown, clientId: string) => { state.order.push(`history:${clientId}`); } }));
vi.mock('@/lib/disputes/first-dispute-package', () => ({ recordFirstDisputePackage: recordFirstMock }));
vi.mock('@/lib/compliance-gate-sync', () => ({ syncComplianceGateStatus: gateMock }));
vi.mock('@/lib/auth', () => ({ auth: authMock }));
vi.mock('@/lib/mfa-status', () => ({ getTwoFactorEnabled: vi.fn(async () => true) }));
vi.mock('@/lib/admin-auth', () => ({ getUserRole: getUserRoleMock }));
vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/email-service', () => ({ triggerAutomation: vi.fn() }));
vi.mock('@/lib/dispute-evidence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dispute-evidence')>()),
  findAwaitingClientConfirmation: findAwaitingMock,
}));

const combinedSent = (id: string, date: string) => ({
  id,
  clientId: 'client-1',
  bureau: 'experian',
  negativeItemId: null,
  itemKind: 'tradeline',
  itemId: null,
  disputeType: 'standard',
  methodology: 'factual',
  escalationPath: 'bureau',
  policyDecision: null,
  sentAt: new Date(`${date}T12:00:00.000Z`),
  responseReceivedAt: new Date(`${date}T12:00:00.000Z`),
  responseDeadline: new Date(`${date}T12:00:00.000Z`),
  outcome: 'updated',
  trackingNumber: null,
  letterContextSnapshot: JSON.stringify({
    items: [
      { id: 'item-1', kind: 'tradeline', creditorName: 'Alpha' },
      { id: 'item-2', kind: 'tradeline', creditorName: 'Beta' },
    ],
  }),
});

const draftWithAnswer = (disputeId: string) => ({
  id: 'draft-1',
  clientId: 'client-1',
  serviceEngagementId: 'eng-1',
  bureau: 'experian',
  negativeItemId: 'item-1',
  itemKind: 'tradeline',
  itemId: 'item-1',
  status: 'draft',
  round: 2,
  disputeType: 'standard',
  methodology: 'factual',
  escalationPath: 'bureau',
  policyDecision: null,
  sentAt: null,
  responseReceivedAt: null,
  responseDeadline: null,
  outcome: null,
  escalationHistory: null,
  creditorName: 'Alpha',
  letterContextSnapshot: JSON.stringify({
    version: 1,
    reasonCodes: ['wrong_balance'],
    items: [{
      id: 'item-1',
      kind: 'tradeline',
      bureau: 'experian',
      creditorName: 'Alpha',
      bureauTemplateFacts: JSON.stringify({ earlierResult: { disputeId, result: 'verified' } }),
    }],
  }),
});

beforeEach(() => {
  vi.clearAllMocks();
  state.currentDispute = null;
  state.sentDisputes = [];
  state.outcomes = [];
  state.updates = 0;
  state.order = [];
  authMock.api.getSession.mockResolvedValue({ user: { id: 'admin-1', email: 'admin@example.com' } });
  getUserRoleMock.mockResolvedValue('super_admin');
  findAwaitingMock.mockResolvedValue(false);
  gateMock.mockResolvedValue({ records: gateRecordsFor(), inCancellationWindow: false });
  recordFirstMock.mockImplementation(async (tx: unknown, input: { afterLock?: (t: unknown) => Promise<void> }) => {
    state.order.push('engagement');
    if (input.afterLock) await input.afterLock(tx);
    return { kind: 'created', event: { id: 'event-1' } };
  });
});

describe('PUT /api/workspace/disputes/[id] send-time history freshness', () => {
  it('refuses marking a draft sent with 409 STALE_HISTORY_ANSWER when a newer dispute was sent after the draft was written', async () => {
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    state.currentDispute = draftWithAnswer('d-comb-1');
    state.sentDisputes = [combinedSent('d-comb-1', '2026-10-01'), combinedSent('d-comb-2', '2026-11-05')];

    const response = await PUT(
      new NextRequest('http://localhost/api/workspace/disputes/draft-1', {
        method: 'PUT',
        body: JSON.stringify({
          status: 'sent',
          submissionMethod: 'certified_mail',
          submissionRecipient: 'Experian',
          submissionDate: '2026-12-10',
        }),
      }),
      { params: Promise.resolve({ id: 'draft-1' }) },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: 'STALE_HISTORY_ANSWER',
      error: 'The dispute history this letter relies on has changed since it was written. Check the latest dispute of this item: record its response if one arrived, or wait for its deadline. Then generate the letter again.',
    });
    expect(state.updates).toBe(0);
  });

  it('refuses moving a draft to ready with 409 STALE_HISTORY_ANSWER when a newer dispute was sent', async () => {
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    state.currentDispute = draftWithAnswer('d-comb-1');
    state.sentDisputes = [combinedSent('d-comb-1', '2026-10-01'), combinedSent('d-comb-2', '2026-11-05')];

    const response = await PUT(
      new NextRequest('http://localhost/api/workspace/disputes/draft-1', {
        method: 'PUT',
        body: JSON.stringify({ status: 'ready' }),
      }),
      { params: Promise.resolve({ id: 'draft-1' }) },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: 'STALE_HISTORY_ANSWER',
      error: 'The dispute history this letter relies on has changed since it was written. Check the latest dispute of this item: record its response if one arrived, or wait for its deadline. Then generate the letter again.',
    });
    expect(state.updates).toBe(0);
  });

  it('refuses sending a draft whose letterContextSnapshot is unreadable', async () => {
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    state.currentDispute = { ...draftWithAnswer('d-comb-1'), letterContextSnapshot: '{not-json' };

    const response = await PUT(
      new NextRequest('http://localhost/api/workspace/disputes/draft-1', {
        method: 'PUT',
        body: JSON.stringify({
          status: 'sent',
          submissionMethod: 'certified_mail',
          submissionRecipient: 'Experian',
          submissionDate: '2026-12-10',
        }),
      }),
      { params: Promise.resolve({ id: 'draft-1' }) },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'LETTER_OR_RECIPIENT_UNAVAILABLE' });
    expect(state.updates).toBe(0);
  });

  it('allows marking a draft sent when its stored history answer still matches current sent history', async () => {
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    state.currentDispute = draftWithAnswer('d-comb-1');
    state.sentDisputes = [combinedSent('d-comb-1', '2026-10-01')];

    const response = await PUT(
      new NextRequest('http://localhost/api/workspace/disputes/draft-1', {
        method: 'PUT',
        body: JSON.stringify({
          status: 'sent',
          submissionMethod: 'certified_mail',
          submissionRecipient: 'Experian',
          submissionDate: '2026-12-10',
        }),
      }),
      { params: Promise.resolve({ id: 'draft-1' }) },
    );

    expect(response.status).toBe(200);
    expect(state.updates).toBe(1);
    // One lock per client, taken first: a send on another engagement of the client waits, and nothing can deadlock.
    expect(state.order).toEqual(['history:client-1', 'engagement', 'dispute']);
  });

  it('marks a letter ready under the client history lock, taken before the dispute lock', async () => {
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    state.currentDispute = draftWithAnswer('d-comb-1');
    state.sentDisputes = [combinedSent('d-comb-1', '2026-10-01')];
    const response = await PUT(new NextRequest('http://localhost/api/workspace/disputes/draft-1', { method: 'PUT', body: JSON.stringify({ status: 'ready' }) }), { params: Promise.resolve({ id: 'draft-1' }) });
    expect(response.status).toBe(200);
    expect(state.order).toEqual(['history:client-1', 'dispute']);
  });
});
