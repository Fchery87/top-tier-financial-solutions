import { describe, expect, it } from 'vitest';
import { decideCollection, type AttemptHistory, type CollectionInput } from '@/lib/payments/decide-collection';

const NOW = new Date('2027-03-20T12:00:00.000Z');
const ISSUED = new Date('2027-03-01T12:00:00.000Z');

function input(overrides: Partial<CollectionInput> = {}): CollectionInput {
  return {
    now: NOW,
    method: 'demand_draft',
    paymentsEnabled: true,
    achAvailable: false,
    holdDays: 10,
    invoice: { status: 'pending', issuedAt: ISSUED, engagementId: 'eng-1' },
    noticeEarliest: new Date('2027-03-11T00:00:00.000Z'),
    balanceCents: 25000,
    payable: { payable: true },
    salesChannel: 'online',
    authorization: { id: 'auth-1', engagementId: 'eng-1', status: 'active' },
    attempts: [],
    ...overrides,
  };
}

const attempt = (overrides: Partial<AttemptHistory>): AttemptHistory => ({
  status: 'returned',
  returnCode: 'R01',
  authorizationId: 'auth-1',
  initiatedAt: new Date('2027-03-12T12:00:00.000Z'),
  returnedAt: new Date('2027-03-14T12:00:00.000Z'),
  ...overrides,
});

describe('decideCollection', () => {
  it('allows a clean first collection for the exact balance', () => {
    const decision = decideCollection(input());
    expect(decision).toEqual({
      ok: true,
      amountCents: 25000,
      attemptNumber: 1,
      noticeSentAt: ISSUED,
      holdUntil: new Date('2027-03-11T12:00:00.000Z'),
    });
  });

  it('refuses when payments are off, before any other check', () => {
    const decision = decideCollection(input({ paymentsEnabled: false, payable: { payable: false, blockers: [] } }));
    expect(decision).toMatchObject({ ok: false, code: 'PAYMENTS_DISABLED' });
  });

  it('refuses ACH until a processor is available', () => {
    expect(decideCollection(input({ method: 'ach' }))).toMatchObject({ ok: false, code: 'ACH_NOT_AVAILABLE' });
    expect(decideCollection(input({ method: 'ach', achAvailable: true }))).toMatchObject({ ok: true });
  });

  it('refuses an invoice that is not pending', () => {
    expect(decideCollection(input({ invoice: { status: 'draft', issuedAt: ISSUED, engagementId: 'eng-1' } }))).toMatchObject({ code: 'INVOICE_NOT_PENDING' });
    expect(decideCollection(input({ invoice: { status: 'paid', issuedAt: ISSUED, engagementId: 'eng-1' } }))).toMatchObject({ code: 'INVOICE_NOT_PENDING' });
  });

  it('refuses an invoice that fails the payable decision', () => {
    const decision = decideCollection(input({ payable: { payable: false, blockers: [{ kind: 'no_services_rendered' }] } }));
    expect(decision).toMatchObject({ ok: false, code: 'INVOICE_NOT_PAYABLE' });
  });

  it('refuses when no notice was sent, and while the hold is running', () => {
    expect(decideCollection(input({ invoice: { status: 'pending', issuedAt: null, engagementId: 'eng-1' } }))).toMatchObject({ code: 'NOTICE_MISSING' });
    const early = new Date('2027-03-10T12:00:00.000Z');
    expect(decideCollection(input({ now: early }))).toMatchObject({ ok: false, code: 'HOLD_ACTIVE' });
  });

  it('allows collection exactly when the hold ends', () => {
    expect(decideCollection(input({ now: new Date('2027-03-11T12:00:00.000Z') }))).toMatchObject({ ok: true });
  });

  it('refuses without an active authorization for this invoice engagement', () => {
    expect(decideCollection(input({ authorization: null }))).toMatchObject({ code: 'NO_AUTHORIZATION' });
    expect(decideCollection(input({ authorization: { id: 'a', engagementId: 'eng-1', status: 'revoked' } }))).toMatchObject({ code: 'NO_AUTHORIZATION' });
    expect(decideCollection(input({ authorization: { id: 'a', engagementId: 'eng-2', status: 'active' } }))).toMatchObject({ code: 'NO_AUTHORIZATION' });
  });

  it('blocks demand drafts for telemarketing and unknown channels, but not ACH', () => {
    expect(decideCollection(input({ salesChannel: 'telemarketing' }))).toMatchObject({ code: 'DRAFT_BLOCKED_TELEMARKETING' });
    expect(decideCollection(input({ salesChannel: null }))).toMatchObject({ code: 'DRAFT_BLOCKED_TELEMARKETING' });
    expect(decideCollection(input({ salesChannel: 'in_person' }))).toMatchObject({ ok: true });
    expect(decideCollection(input({ method: 'ach', achAvailable: true, salesChannel: 'telemarketing' }))).toMatchObject({ ok: true });
  });

  it('refuses while another attempt is in flight', () => {
    expect(decideCollection(input({ attempts: [attempt({ status: 'pending', returnCode: null, returnedAt: null })] }))).toMatchObject({ code: 'ATTEMPT_IN_FLIGHT' });
    expect(decideCollection(input({ attempts: [attempt({ status: 'submitted', returnCode: null, returnedAt: null })] }))).toMatchObject({ code: 'ATTEMPT_IN_FLIGHT' });
  });

  it('ignores failed attempts and numbers the next one after all of them', () => {
    const decision = decideCollection(input({ attempts: [attempt({ status: 'failed', returnCode: null, returnedAt: null })] }));
    expect(decision).toMatchObject({ ok: true, attemptNumber: 2 });
  });

  it('allows a retry after a retryable return, once a fresh hold has passed', () => {
    const returned = attempt({});
    const tooSoon = new Date('2027-03-20T12:00:00.000Z'); // 6 days after the return
    expect(decideCollection(input({ now: tooSoon, attempts: [returned] }))).toMatchObject({ code: 'HOLD_ACTIVE' });
    const later = new Date('2027-03-24T12:00:00.000Z'); // 10 days after the return
    const decision = decideCollection(input({ now: later, attempts: [returned] }));
    expect(decision).toMatchObject({ ok: true, attemptNumber: 2, noticeSentAt: returned.returnedAt });
  });

  it('never retries after an unauthorized or unknown return', () => {
    const later = new Date('2027-04-01T12:00:00.000Z');
    expect(decideCollection(input({ now: later, attempts: [attempt({ returnCode: 'R10' })] }))).toMatchObject({ code: 'RETURN_NOT_RETRYABLE' });
    expect(decideCollection(input({ now: later, attempts: [attempt({ returnCode: 'ZZZ' })] }))).toMatchObject({ code: 'RETURN_NOT_RETRYABLE' });
  });

  it('keeps a never-retry return refused under the same authorization', () => {
    const later = new Date('2027-04-01T12:00:00.000Z');
    expect(decideCollection(input({ now: later, attempts: [attempt({ returnCode: 'R10', authorizationId: 'auth-1' })] }))).toMatchObject({ code: 'RETURN_NOT_RETRYABLE' });
  });

  it('lets a new authorization clear a never-retry return from an older one', () => {
    const later = new Date('2027-04-01T12:00:00.000Z');
    const decision = decideCollection(input({ now: later, attempts: [attempt({ returnCode: 'R10', authorizationId: 'auth-old' })] }));
    expect(decision).toMatchObject({ ok: true, attemptNumber: 2 });
  });

  it('counts retries across authorizations toward the limit', () => {
    const base = new Date('2027-03-12T12:00:00.000Z');
    const day = (n: number) => new Date(base.getTime() + n * 86_400_000);
    const history = [
      attempt({ authorizationId: 'auth-a', initiatedAt: day(0), returnedAt: day(2) }),
      attempt({ authorizationId: 'auth-b', initiatedAt: day(14), returnedAt: day(16) }),
      attempt({ authorizationId: 'auth-c', initiatedAt: day(28), returnedAt: day(30) }),
    ];
    expect(decideCollection(input({ now: day(60), attempts: history }))).toMatchObject({ code: 'RETRY_LIMIT_REACHED' });
  });

  it('starts the retry window from the first counted attempt, not a failed one', () => {
    const base = new Date('2027-03-12T12:00:00.000Z');
    const day = (n: number) => new Date(base.getTime() + n * 86_400_000);
    const history = [
      attempt({ status: 'failed', returnCode: null, returnedAt: null, initiatedAt: day(0) }),
      attempt({ initiatedAt: day(100), returnedAt: day(102) }),
    ];
    expect(decideCollection(input({ now: day(200), attempts: history }))).toMatchObject({ ok: true });
  });

  it('uses a 10-day hold when holdDays is below the floor or not a number', () => {
    const before = new Date('2027-03-10T12:00:00.000Z');
    const atFloor = new Date('2027-03-11T12:00:00.000Z');
    for (const holdDays of [3, 0, Number.NaN]) {
      expect(decideCollection(input({ holdDays, now: before }))).toMatchObject({ ok: false, code: 'HOLD_ACTIVE' });
      expect(decideCollection(input({ holdDays, now: atFloor }))).toMatchObject({ ok: true });
    }
  });

  it('honors a hold longer than the floor', () => {
    expect(decideCollection(input({ holdDays: 14, now: new Date('2027-03-11T12:00:00.000Z') }))).toMatchObject({ ok: false, code: 'HOLD_ACTIVE' });
    expect(decideCollection(input({ holdDays: 14, now: new Date('2027-03-15T12:00:00.000Z') }))).toMatchObject({ ok: true });
  });

  it('stops after the initial attempt plus two re-attempts have all returned', () => {
    const base = new Date('2027-03-12T12:00:00.000Z');
    const day = (n: number) => new Date(base.getTime() + n * 86_400_000);
    const history = [
      attempt({ initiatedAt: day(0), returnedAt: day(2) }),
      attempt({ initiatedAt: day(14), returnedAt: day(16) }),
      attempt({ initiatedAt: day(28), returnedAt: day(30) }),
    ];
    expect(decideCollection(input({ now: day(60), attempts: history }))).toMatchObject({ code: 'RETRY_LIMIT_REACHED' });
    expect(decideCollection(input({ now: day(60), attempts: history.slice(0, 2) }))).toMatchObject({ ok: true, attemptNumber: 3 });
  });

  it('stops retrying 180 days after the first attempt', () => {
    const first = new Date('2027-03-12T12:00:00.000Z');
    const late = new Date(first.getTime() + 181 * 86_400_000);
    const history = [attempt({ initiatedAt: first, returnedAt: new Date(first.getTime() + 2 * 86_400_000) })];
    expect(decideCollection(input({ now: late, attempts: history }))).toMatchObject({ code: 'RETRY_WINDOW_PASSED' });
  });

  it('refuses when there is nothing left to collect', () => {
    expect(decideCollection(input({ balanceCents: 0 }))).toMatchObject({ code: 'NOTHING_TO_COLLECT' });
  });

  it('refuses NOTICE_MISSING when no advance notice is recorded', () => {
    expect(decideCollection(input({ noticeEarliest: null }))).toEqual({
      ok: false,
      code: 'NOTICE_MISSING',
      reason: 'No advance notice is recorded for this invoice. Re-send the notice before collecting',
    });
  });

  it('waits for the notice date when it is later than the computed hold', () => {
    const noticeEarliest = new Date('2027-03-15T00:00:00.000Z');
    expect(decideCollection(input({ noticeEarliest, now: new Date('2027-03-14T23:59:00.000Z') }))).toMatchObject({ ok: false, code: 'HOLD_ACTIVE' });
    expect(decideCollection(input({ noticeEarliest, now: new Date('2027-03-15T00:00:00.000Z') }))).toEqual(expect.objectContaining({ ok: true, holdUntil: noticeEarliest }));
  });
});
