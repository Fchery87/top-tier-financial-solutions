import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { setServerLogSinkForTests } from '@/lib/server-logger';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { blockingIdentities, unreadableRejections, isNegativeAccountRow, planBackfill, planBackfillWithoutReport, planDetection, withoutAnswered, type DetectionCandidate, type DetectionFacts } from '@/lib/deletion-detection';

// Only the candidate-loader test below reads through the database; the planners are pure.
const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));

const baseline = {
  id: 'old-1', bureau: 'experian', creditorName: 'MIDLAND', originalCreditor: 'CAPITAL ONE', accountNumber: '****1234',
  accountType: 'collection', accountStatus: 'collection', dateOpened: new Date('2021-03-15'), balance: 120000, isNegative: true,
};
const unrelated = { id: 'x', bureau: 'transunion', creditorName: 'CHASE', originalCreditor: null, accountNumber: '****9999', accountType: 'credit_card', accountStatus: 'open', dateOpened: new Date('2015-01-01'), balance: 100, isNegative: false };
const proofReport = (o: Partial<DetectionFacts['proofReport']> = {}): DetectionFacts['proofReport'] =>
  ({ id: 'r-2', bureau: 'combined', parseStatus: 'completed', parserReviewStatus: 'approved', reportDate: new Date('2024-03-01'), ...o });
const candidate = (o: Partial<DetectionCandidate> = {}): DetectionCandidate => ({
  negativeItemId: 'n-1', disputeId: 'd-1', disputeRound: 1, bureau: 'experian', itemType: 'collection', baselineReportId: 'r-1', baseline,
  baselineReportDate: new Date('2024-01-01'), disputeSentAt: new Date('2024-01-15'), disputeResponseReceivedAt: null, ...o,
});
const facts = (overrides: Partial<DetectionFacts> = {}): DetectionFacts => ({
  proofReport: proofReport(),
  proofRows: [{ ...unrelated, bureau: 'experian' }],
  candidates: [candidate()],
  existingIdentities: new Set(),
  supersededBureaus: new Set(),
  guards: { legacyCutoff: null, termsLockedAt: new Date('2024-01-01') },
  prices: { deletion: { collection: 15000, other: 10000 } },
  ...overrides,
});
describe('planDetection', () => {
  it('plans a detected charge at the frozen collection price', () => {
    const plan = planDetection(facts());
    expect(plan.charges).toHaveLength(1);
    expect(plan.charges[0]).toMatchObject({ status: 'detected', amountCents: 15000, tradelineIdentity: 'experian|digits:1234|2021-03' });
    expect(JSON.parse(plan.charges[0].matchSignals)).toMatchObject({ kind: 'gone' });
  });

  it('skips everything when the report is not approved', () => {
    const plan = planDetection(facts({ proofReport: proofReport({ parserReviewStatus: 'needs_review' }) }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('report_not_approved');
  });

  it('skips when the parse did not complete', () => {
    const plan = planDetection(facts({ proofReport: proofReport({ parseStatus: 'failed' }) }));
    expect(plan.skipped[0].reason).toBe('report_not_approved');
  });

  it('skips a bureau a single-bureau report does not cover', () => {
    const plan = planDetection(facts({ proofReport: proofReport({ bureau: 'equifax' }) }));
    expect(plan.skipped[0].reason).toBe('bureau_not_covered');
  });

  it('treats a missing or unrecognized report bureau as covering nothing', () => {
    for (const bureau of [null, '', 'exp', 'mystery']) {
      const plan = planDetection(facts({ proofReport: proofReport({ bureau }) }));
      expect(plan.charges).toEqual([]);
      expect(plan.skipped[0].reason).toBe('bureau_not_covered');
    }
  });

  it('does not let a combined report prove absence on a bureau it parsed no rows for', () => {
    const plan = planDetection(facts({ proofRows: [unrelated] }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('bureau_not_covered');
  });

  it('detects on a combined report that parsed other rows for this bureau', () => {
    const plan = planDetection(facts({ proofRows: [{ ...unrelated, bureau: 'experian' }] }));
    expect(plan.charges[0].status).toBe('detected');
  });

  it('creates nothing from an approved report with no parsed accounts', () => {
    for (const bureau of ['combined', 'experian']) {
      const plan = planDetection(facts({ proofReport: proofReport({ bureau }), proofRows: [] }));
      expect(plan.charges).toEqual([]);
      expect(plan.skipped[0].reason).toBe('bureau_not_covered');
    }
  });

  it('does not let a single-bureau report prove absence without rows for that bureau', () => {
    const plan = planDetection(facts({ proofReport: proofReport({ bureau: 'experian' }), proofRows: [unrelated] }));
    expect(plan.charges).toEqual([]);
  });

  it('skips an undated proof report, such as a December pull uploaded in March', () => {
    const plan = planDetection(facts({ proofReport: proofReport({ reportDate: null }) }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('proof_report_undated');
  });

  it('skips when the baseline report is undated', () => {
    const plan = planDetection(facts({ candidates: [candidate({ baselineReportDate: null })] }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('baseline_undated');
  });

  it('skips a dispute that was never sent', () => {
    const plan = planDetection(facts({ candidates: [candidate({ disputeSentAt: null })] }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('dispute_not_sent');
  });

  it('skips a pull dated between the baseline and the dispute being sent', () => {
    const plan = planDetection(facts({ proofReport: proofReport({ reportDate: new Date('2024-01-10') }) }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('proof_not_newer');
  });

  it('skips a pull dated the same instant as the dispute being sent', () => {
    const plan = planDetection(facts({ proofReport: proofReport({ reportDate: new Date('2024-01-15') }) }));
    expect(plan.skipped[0].reason).toBe('proof_not_newer');
  });

  it('skips a bureau a newer approved report already covers', () => {
    const plan = planDetection(facts({ supersededBureaus: new Set(['experian']) }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('superseded_by_newer_report');
  });

  it('skips a tradeline that already has a live charge', () => {
    const plan = planDetection(facts({ existingIdentities: new Set(['experian|digits:1234|2021-03']) }));
    expect(plan.skipped[0].reason).toBe('already_charged');
  });

  it('plans one charge when two candidates share a tradeline', () => {
    const first = candidate();
    const plan = planDetection(facts({ candidates: [first, { ...first, negativeItemId: 'n-2', disputeId: 'd-2', disputeRound: 2 }] }));
    expect(plan.charges).toHaveLength(1);
    expect(plan.skipped[0].reason).toBe('already_charged');
  });

  it('runs twice on the same report without a second charge', () => {
    // First run plans one charge; the second run sees that charge's identity as live and plans none.
    const first = planDetection(facts());
    expect(first.charges).toHaveLength(1);
    const second = planDetection(facts({ existingIdentities: new Set(first.charges.map((charge) => charge.tradelineIdentity)) }));
    expect(second.charges).toHaveLength(0);
    expect(second.skipped.map((entry) => entry.reason)).toEqual(['already_charged']);
  });

  it('does not mutate the caller identity set', () => {
    const input = facts();
    planDetection(input);
    expect(input.existingIdentities.size).toBe(0);
  });

  it('skips when the item is still on the report', () => {
    const plan = planDetection(facts({ proofRows: [{ ...baseline, id: 'new-1' }] }));
    expect(plan.skipped[0].reason).toBe('still_present');
  });

  it('plans needs_review for a possible transfer', () => {
    const plan = planDetection(facts({ proofRows: [{ ...baseline, id: 'new-2', creditorName: 'LVNV', accountNumber: '****8888', dateOpened: new Date('2023-01-01') }] }));
    expect(plan.charges[0].status).toBe('needs_review');
    expect(JSON.parse(plan.charges[0].matchSignals)).toMatchObject({ kind: 'uncertain', reason: 'possible_transfer' });
  });

  it('creates nothing without locked fee terms', () => {
    const plan = planDetection(facts({ prices: null }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('fee_terms_not_locked');
  });

  it('creates nothing when the frozen price is not positive', () => {
    const plan = planDetection(facts({ prices: { deletion: { collection: 0, other: 0 } } }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('fee_terms_not_locked');
  });

  it('plans needs_review when the baseline has no tradeline identity', () => {
    const plan = planDetection(facts({ candidates: [candidate({ baseline: { ...baseline, dateOpened: null } })] }));
    expect(plan.charges[0]).toMatchObject({ status: 'needs_review', tradelineIdentity: 'experian|item:n-1' });
  });

  it('matches on original values and records live corrections as evidence', () => {
    const facts1 = facts({
      corrections: {
        'old-1': [
          { field: 'account_number', originalValue: '****1234', correctedValue: '****9876', reason: 'Misread', createdById: 'u-1', createdAt: new Date('2026-12-01T00:00:00Z'), supersededAt: null },
          { field: 'balance', originalValue: '120000', correctedValue: '1000', reason: 'Not a matching field', createdById: 'u-1', createdAt: new Date('2026-12-01T00:00:00Z'), supersededAt: null },
          { field: 'creditor_name', originalValue: 'MIDLAND', correctedValue: 'OLD', reason: 'Superseded', createdById: 'u-1', createdAt: new Date('2026-11-01T00:00:00Z'), supersededAt: new Date('2026-12-01T00:00:00Z') },
        ],
      },
    });
    const charge = planDetection(facts1).charges[0];
    expect(charge).toMatchObject({ status: 'detected', tradelineIdentity: 'experian|digits:1234|2021-03' });
    expect(charge.baseline.accountNumber).toBe('****1234');
    const signals = JSON.parse(charge.matchSignals);
    expect(signals.accountNumberCompared).toBe('****1234');
    expect(signals.corrections).toEqual([{ field: 'account_number', original: '****1234', corrected: '****9876', reason: 'Misread', at: '2026-12-01T00:00:00.000Z' }]);
  });

  it('records no corrections entry when the baseline has none', () => {
    const signals = JSON.parse(planDetection(facts()).charges[0].matchSignals);
    expect(signals.corrections).toBeUndefined();
  });

  it('always sends a manual item charge to review', () => {
    const manualBaseline = { ...baseline, id: 'n-1', accountNumber: null, dateOpened: null, accountType: null, accountStatus: null };
    const plan = planDetection(facts({ candidates: [candidate({ baseline: manualBaseline, manual: true })] }));
    expect(plan.charges).toHaveLength(1);
    expect(plan.charges[0].status).toBe('needs_review');
    expect(JSON.parse(plan.charges[0].matchSignals)).toMatchObject({ reviewReason: 'manual_item' });
  });

  it('keeps the reason it would otherwise have had as the prior review reason', () => {
    const preTermsFacts = facts({ candidates: [candidate({ manual: true, disputeSentAt: new Date('2023-12-01') })], guards: { legacyCutoff: null, termsLockedAt: new Date('2024-01-01') } });
    expect(JSON.parse(planDetection(preTermsFacts).charges[0].matchSignals)).toMatchObject({ reviewReason: 'manual_item', priorReviewReason: 'pre_terms_dispute' });
  });

  it('stores priced typeChoices for 2+ types, omits them for one type, and keeps them when another review reason comes first', () => {
    const prices = { deletion: { collection: 15000, charge_off: 20000, late_payment: 7500, other: 10000 } };
    const single = planDetection(facts({ prices }));
    expect(JSON.parse(single.charges[0].matchSignals)).not.toHaveProperty('typeChoices');

    const multi = planDetection(facts({ prices, candidates: [candidate({ itemTypes: ['collection', 'charge_off'] })] }));
    expect(multi.charges[0]).toMatchObject({ status: 'needs_review', itemType: 'collection', amountCents: 15000 });
    expect(JSON.parse(multi.charges[0].matchSignals)).toMatchObject({
      reviewReason: 'item_types_disagree',
      typeChoices: [
        { itemType: 'collection', amountCents: 15000 },
        { itemType: 'charge_off', amountCents: 20000 },
      ],
    });

    // When another review reason comes first (manual_item is shown before item_types_disagree), typeChoices is still stored.
    const manualMulti = planDetection(facts({ prices, candidates: [candidate({ manual: true, itemTypes: ['collection', 'late_payment'] })] }));
    expect(JSON.parse(manualMulti.charges[0].matchSignals)).toMatchObject({
      reviewReason: 'manual_item',
      priorReviewReason: 'item_types_disagree',
      typeChoices: [
        { itemType: 'collection', amountCents: 15000 },
        { itemType: 'late_payment', amountCents: 7500 },
      ],
    });

    // When any choice has a non-positive price, the charge is skipped with fee_terms_not_locked.
    const badPrice = planDetection(facts({
      prices: { deletion: { collection: 15000, charge_off: 0, other: 10000 } },
      candidates: [candidate({ itemTypes: ['collection', 'charge_off'] })],
    }));
    expect(badPrice.charges).toEqual([]);
    expect(badPrice.skipped[0].reason).toBe('fee_terms_not_locked');
  });

  it('keeps a manual item in review even when it has a tradeline identity', () => {
    const plan = planDetection(facts({ candidates: [candidate({ manual: true })] }));
    expect(plan.charges[0].status).toBe('needs_review');
    expect(JSON.parse(plan.charges[0].matchSignals)).toMatchObject({ reviewReason: 'manual_item' });
  });
});

describe('isNegativeAccountRow', () => {
  const row = (o: Partial<{ accountStatus: string | null; accountType: string | null; paymentStatus: string | null }>) =>
    isNegativeAccountRow({ accountStatus: null, accountType: null, paymentStatus: null, ...o });
  it('flags collections, charge-offs and late statuses only', () => {
    expect(row({ accountStatus: 'collection' })).toBe(true);
    expect(row({ accountStatus: 'charge_off' })).toBe(true);
    expect(row({ accountType: 'collection' })).toBe(true);
    expect(row({ paymentStatus: '30_days_late' })).toBe(true);
    expect(row({ paymentStatus: 'current', accountStatus: 'open' })).toBe(false);
    expect(row({})).toBe(false);
  });
});

describe('planBackfill', () => {
  it('forces a charge that live detection would mark detected to needs_review', () => {
    expect(planDetection(facts()).charges[0].status).toBe('detected');
    const plan = planBackfill(facts());
    expect(plan.charges).toHaveLength(1);
    expect(plan.charges[0]).toMatchObject({ status: 'needs_review', amountCents: 15000 });
    expect(JSON.parse(plan.charges[0].matchSignals)).toMatchObject({ kind: 'gone', reviewReason: 'backfill', source: 'backfill', proofReportId: 'r-2' });
  });

  it('preserves typeChoices on backfilled charges with 2+ types and omits them for one type', () => {
    const prices = { deletion: { collection: 15000, charge_off: 20000, other: 10000 } };
    expect(JSON.parse(planBackfill(facts({ prices })).charges[0].matchSignals)).not.toHaveProperty('typeChoices');
    const multi = planBackfill(facts({ prices, candidates: [candidate({ itemTypes: ['collection', 'charge_off'] })] }));
    expect(JSON.parse(multi.charges[0].matchSignals)).toMatchObject({
      reviewReason: 'backfill',
      priorReviewReason: 'item_types_disagree',
      typeChoices: [
        { itemType: 'collection', amountCents: 15000 },
        { itemType: 'charge_off', amountCents: 20000 },
      ],
    });
  });

  it('keeps every live safety rule', () => {
    expect(planBackfill(facts({ proofReport: proofReport({ parserReviewStatus: 'needs_review' }) })).skipped[0].reason).toBe('report_not_approved');
    expect(planBackfill(facts({ proofReport: proofReport({ reportDate: new Date('2024-01-10') }) })).skipped[0].reason).toBe('proof_not_newer');
    expect(planBackfill(facts({ proofReport: proofReport({ reportDate: null }) })).skipped[0].reason).toBe('proof_report_undated');
    expect(planBackfill(facts({ proofRows: [unrelated] })).skipped[0].reason).toBe('bureau_not_covered');
    expect(planBackfill(facts({ prices: null })).skipped[0].reason).toBe('fee_terms_not_locked');
    expect(planBackfill(facts({ proofRows: [{ ...baseline }] })).skipped[0].reason).toBe('still_present');
    expect(planBackfill(facts({ existingIdentities: new Set(['experian|digits:1234|2021-03']) })).skipped[0].reason).toBe('already_charged');
  });
});

describe('planBackfillWithoutReport', () => {
  const input = (o: Record<string, unknown> = {}) => ({ candidate: candidate(), prices: { deletion: { collection: 15000, other: 10000 } }, existingIdentities: new Set<string>(), ...o });

  it('plans a needs_review charge with no proof report, marked backfill_without_report', () => {
    const planned = planBackfillWithoutReport(input());
    if (!('charge' in planned)) throw new Error('expected a charge');
    expect(planned.charge).toMatchObject({ status: 'needs_review', amountCents: 15000, proofReportId: null });
    expect(JSON.parse(planned.charge.matchSignals)).toMatchObject({ reason: 'backfill_without_report', reviewReason: 'backfill_without_report', source: 'backfill' });
  });

  it('records live corrections to matching fields as evidence', () => {
    const planned = planBackfillWithoutReport(input({
      corrections: [{ field: 'creditor_name', originalValue: 'MIDLAND', correctedValue: 'MIDLAND FUNDING', reason: 'Typo', createdById: 'u-1', createdAt: new Date('2026-12-01T00:00:00Z'), supersededAt: null }],
    }));
    if (!('charge' in planned)) throw new Error('expected a charge');
    expect(planned.charge.baseline.creditorName).toBe('MIDLAND');
    expect(JSON.parse(planned.charge.matchSignals).corrections).toEqual([{ field: 'creditor_name', original: 'MIDLAND', corrected: 'MIDLAND FUNDING', reason: 'Typo', at: '2026-12-01T00:00:00.000Z' }]);
  });

  it('marks a manual item so the dialog can say why it needs review', () => {
    const planned = planBackfillWithoutReport(input({ candidate: candidate({ manual: true }) }));
    if (!('charge' in planned)) throw new Error('expected a charge');
    expect(JSON.parse(planned.charge.matchSignals)).toMatchObject({ reviewReason: 'backfill_without_report', priorReviewReason: 'manual_item' });
  });

  it('stores priced typeChoices for 2+ types, omits them for one type, and keeps them when another reason comes first', () => {
    const prices = { deletion: { collection: 15000, charge_off: 20000, other: 10000 } };
    const single = planBackfillWithoutReport(input({ prices }));
    if (!('charge' in single)) throw new Error('expected a charge');
    expect(JSON.parse(single.charge.matchSignals)).not.toHaveProperty('typeChoices');

    const multi = planBackfillWithoutReport(input({ prices, candidate: candidate({ itemTypes: ['collection', 'charge_off'] }) }));
    if (!('charge' in multi)) throw new Error('expected a charge');
    expect(JSON.parse(multi.charge.matchSignals)).toMatchObject({
      reviewReason: 'backfill_without_report',
      priorReviewReason: 'item_types_disagree',
      typeChoices: [
        { itemType: 'collection', amountCents: 15000 },
        { itemType: 'charge_off', amountCents: 20000 },
      ],
    });

    const manualMulti = planBackfillWithoutReport(input({ prices, candidate: candidate({ manual: true, itemTypes: ['collection', 'charge_off'] }) }));
    if (!('charge' in manualMulti)) throw new Error('expected a charge');
    expect(JSON.parse(manualMulti.charge.matchSignals)).toMatchObject({
      reviewReason: 'backfill_without_report',
      priorReviewReason: 'manual_item',
      typeChoices: [
        { itemType: 'collection', amountCents: 15000 },
        { itemType: 'charge_off', amountCents: 20000 },
      ],
    });

    expect(planBackfillWithoutReport(input({
      prices: { deletion: { collection: 15000, charge_off: 0, other: 10000 } },
      candidate: candidate({ itemTypes: ['collection', 'charge_off'] }),
    }))).toEqual({ skip: 'fee_terms_not_locked' });
  });

  it('skips without locked prices and for an identity already charged', () => {
    expect(planBackfillWithoutReport(input({ prices: null }))).toEqual({ skip: 'fee_terms_not_locked' });
    expect(planBackfillWithoutReport(input({ existingIdentities: new Set(['experian|digits:1234|2021-03']) }))).toEqual({ skip: 'already_charged' });
  });
});

describe('legacy and pre-terms guards', () => {
  const legacyFacts = (candidateOverrides: Partial<DetectionCandidate>, guards = { legacyCutoff: new Date('2026-04-01') as Date | null, termsLockedAt: new Date('2026-06-01') as Date | null }) =>
    facts({
      proofReport: proofReport({ reportDate: new Date('2026-12-10') }),
      candidates: [candidate({ baselineReportDate: new Date('2026-01-01'), disputeSentAt: new Date('2026-02-01'), ...candidateOverrides })],
      guards,
    });

  it('creates no charge for a round-1 dispute answered before the legacy invoice', () => {
    const plan = planDetection(legacyFacts({ disputeResponseReceivedAt: new Date('2026-03-15') }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('covered_by_legacy_invoice');
  });

  it('creates no charge for a dispute answered before the terms were locked', () => {
    const plan = planDetection(legacyFacts({ disputeResponseReceivedAt: new Date('2026-05-01') }, { legacyCutoff: null, termsLockedAt: new Date('2026-06-01') }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('before_terms_locked');
  });

  it('forces needs_review for a dispute sent before the terms with no response yet', () => {
    const plan = planDetection(legacyFacts({ disputeResponseReceivedAt: null }, { legacyCutoff: null, termsLockedAt: new Date('2026-06-01') }));
    expect(plan.charges).toHaveLength(1);
    expect(plan.charges[0].status).toBe('needs_review');
    expect(JSON.parse(plan.charges[0].matchSignals)).toMatchObject({ kind: 'gone', reviewReason: 'pre_terms_dispute' });
  });

  it('treats unknown lock time as pre-terms', () => {
    const plan = planDetection(legacyFacts({ disputeResponseReceivedAt: null }, { legacyCutoff: null, termsLockedAt: null }));
    expect(plan.charges[0].status).toBe('needs_review');
    expect(planDetection(legacyFacts({ disputeResponseReceivedAt: new Date('2026-07-01') }, { legacyCutoff: null, termsLockedAt: null })).charges).toEqual([]);
  });

  it('still detects a dispute sent and answered after the terms were locked', () => {
    const plan = planDetection(legacyFacts({ disputeSentAt: new Date('2026-07-01'), disputeResponseReceivedAt: new Date('2026-08-01') }));
    expect(plan.charges[0].status).toBe('detected');
  });
});

describe('blockingIdentities', () => {
  const row = (o: object) => ({ identity: 'experian|digits:1234|2021-03', status: 'rejected', rejectionReason: 'wrong match', updatedAt: new Date('2024-02-01'), ...o });
  it('blocks a staff-rejected charge forever', () => {
    expect(blockingIdentities([row({})], new Date('2030-01-01')).has('experian|digits:1234|2021-03')).toBe(true);
    const plan = planDetection(facts({ existingIdentities: blockingIdentities([row({})], new Date('2024-03-01')) }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('already_charged');
  });
  it('lets a reinserted rejection be detected again only by a later report', () => {
    expect(blockingIdentities([row({ rejectionReason: 'reinserted' })], new Date('2024-03-01')).size).toBe(0);
    expect(blockingIdentities([row({ rejectionReason: 'reinserted' })], new Date('2024-02-01')).size).toBe(1);
    expect(blockingIdentities([row({ rejectionReason: 'reinserted' })], null).size).toBe(1);
  });
  it('never bills, and reports, a removed item whose rejection reason cannot be read', () => {
    const bad = row({ rejectionReason: `v3:missing_key:${'a'.repeat(24)}:${'b'.repeat(32)}:${'c'.repeat(32)}` });
    const plan = (rows: ReturnType<typeof row>[], extra: object = {}) => {
      const at = new Date('2024-03-01');
      return planDetection(facts({ existingIdentities: blockingIdentities(rows, at), unreadableIdentities: unreadableRejections(rows, at), ...extra }));
    };
    expect(plan([bad]).charges).toEqual([]);
    expect(plan([bad]).skipped.map((skip) => skip.reason)).toEqual(['billing_evidence_unreadable']);
    // A readable reinsertion on the same account settles nothing; a readable rejection or a live charge does.
    expect(plan([bad, row({ rejectionReason: 'reinserted' })]).skipped[0].reason).toBe('billing_evidence_unreadable');
    expect(plan([bad, row({})]).skipped[0].reason).toBe('already_charged');
    expect(plan([bad, row({ status: 'verified', rejectionReason: null })]).skipped[0].reason).toBe('already_charged');
    // A report no newer than the rejection could not have released it either way.
    expect(unreadableRejections([bad], new Date('2024-02-01')).size).toBe(0);
    expect(unreadableRejections([bad], null).size).toBe(0);
    // Still on the report: nothing to bill, so nothing to hold.
    expect(plan([bad], { proofRows: [candidate().baseline] }).skipped[0].reason).toBe('still_present');
  });
  it('holds only the unreadable account, also through a sibling item, and bills it once the reason is readable', () => {
    const at = new Date('2024-03-01');
    const unreadable = `v3:missing_key:${'a'.repeat(24)}:${'b'.repeat(32)}:${'c'.repeat(32)}`;
    const other = candidate({ negativeItemId: 'n-2', disputeId: 'd-2', baseline: { ...baseline, id: 'old-2', creditorName: 'PORTFOLIO', accountNumber: '****7777', dateOpened: new Date('2019-06-01') } });
    // The earlier charge was recorded against a sibling item, so only its alias matches.
    const plan = (rejectionReason: string) => {
      const rows = [row({ identity: 'experian|item:n-9', rejectionReason })];
      return planDetection(facts({
        candidates: [candidate({ siblingItemIds: ['n-9'] }), other],
        existingIdentities: blockingIdentities(rows, at), unreadableIdentities: unreadableRejections(rows, at),
      }));
    };
    const held = plan(unreadable);
    expect(held.charges.map((charge) => charge.negativeItemId)).toEqual(['n-2']);
    expect(held.skipped).toEqual([{ negativeItemId: 'n-1', bureau: 'experian', reason: 'billing_evidence_unreadable' }]);
    expect(plan('reinserted').charges.map((charge) => charge.negativeItemId)).toEqual(['n-1', 'n-2']);
    expect(plan('wrong match').skipped.map((skip) => skip.reason)).toEqual(['already_charged']);
  });
  it('blocks live charges regardless of reason', () => {
    expect(blockingIdentities([row({ status: 'verified', rejectionReason: null })], new Date('2030-01-01')).size).toBe(1);
  });
});

describe('candidate loader', () => {
  it('joins a dispute only to a negative item of the same client', async () => {
    const chain = queryChain([]);
    dbMock.select.mockReturnValueOnce(chain);
    const { loadDisputeCandidates } = await import('@/lib/deletion-detection');
    // A dispute naming another client's item finds no joined row, so it never becomes a candidate.
    await expect(loadDisputeCandidates('d-1', 'e-1')).resolves.toEqual([]);
    const dialect = new PgDialect();
    const conditions = [...chain.innerJoin.mock.calls.map((call) => call[1]), ...chain.where.mock.calls.map((call) => call[0])]
      .map((condition) => dialect.sqlToQuery(condition as SQL).sql)
      .join(' and ');
    expect(conditions).toContain('"disputes"."negative_item_id" = "negative_items"."id"');
    expect(conditions).toContain('"negative_items"."client_id" = "disputes"."client_id"');
  });

  it('requires a sent-looking status, and a recorded send date checked on the loaded row', async () => {
    const chain = queryChain([]);
    dbMock.select.mockReturnValueOnce(chain);
    const { loadDisputeCandidates } = await import('@/lib/deletion-detection');
    await loadDisputeCandidates('d-1', 'e-1');
    const dialect = new PgDialect();
    const where = chain.where.mock.calls.map((call) => dialect.sqlToQuery(call[0] as SQL).sql).join(' and ');
    expect(where).toContain('"disputes"."status" in');
  });
});

describe('every account and bureau a sent letter covers', () => {
  const row = (o: object = {}) => ({
    disputeId: 'd-1', negativeItemId: 'n-1', bureau: 'direct', escalationPath: 'collector', disputeType: 'debt_validation', methodology: 'debt_validation', round: 1,
    itemType: 'collection', creditAccountId: 'a-ex', sentAt: new Date('2024-01-15'), baselineReportId: 'r-1', baselineVersion: '1',
    baselineReportDate: new Date('2024-01-01'), baselineReviewStatus: 'approved', baselineRawData: '{}', source: 'parsed', creditorName: 'MIDLAND', originalCreditor: null, amount: 1, ...o,
  });
  const reported = (id: string, bureau: string, tradelineKey = 'k1') => ({ id, bureau, creditorName: 'MIDLAND', originalCreditor: null, accountNumber: '****1234',
    accountType: 'collection', accountStatus: 'collection', paymentStatus: null, dateOpened: new Date('2022-01-01'), balance: 1, tradelineKey });
  // Unless a test says otherwise the account has one stored item, negative at all three bureaus.
  const item = (id: string, creditAccountId: string, at: string[] = ['onTransunion', 'onExperian', 'onEquifax'], o: object = {}) => ({ id, itemType: 'collection', creditAccountId, itemBureau: 'combined', source: 'parsed',
    onTransunion: at.includes('onTransunion'), onExperian: at.includes('onExperian'), onEquifax: at.includes('onEquifax'), ...o });
  const load = async (rows: object[], accounts: object[], items: object[] = [item('n-1', 'a-ex'), item('n-2', 'b-ex')]) => {
    dbMock.select.mockReset();
    dbMock.select.mockReturnValueOnce(queryChain(rows)).mockReturnValueOnce(queryChain(accounts)).mockReturnValueOnce(queryChain(items));
    const { loadEngagementCandidates } = await import('@/lib/deletion-detection');
    const { candidates, skipped } = await loadEngagementCandidates('e-1');
    return { pairs: candidates.map((entry) => [entry.disputeId, entry.negativeItemId, entry.bureau]), candidates, skipped };
  };

  const cleared = (bureau: string) => ({ id: `o-${bureau}`, bureau, creditorName: 'CHASE', originalCreditor: null, accountNumber: '****9999', accountType: 'credit_card', accountStatus: 'open', dateOpened: new Date('2015-01-01'), balance: 9, isNegative: false });
  /** Plans against a newer report on which every bureau has dropped the account. */
  const planCleared = (candidates: DetectionCandidate[], o: Partial<DetectionFacts> = {}) => planDetection(facts({
    proofReport: { id: 'r-2', bureau: 'combined', parseStatus: 'completed', parserReviewStatus: 'approved', reportDate: new Date('2024-06-01') },
    proofRows: [cleared('transunion'), cleared('experian'), cleared('equifax')], candidates, ...o,
  }));
  const charged = (candidates: DetectionCandidate[], o: Partial<DetectionFacts> = {}) =>
    planCleared(candidates, o).charges.map((charge) => [charge.disputeId, charge.negativeItemId, charge.bureau, charge.status]);

  describe('an account stored as two items because its bureaus disagree', () => {
    const split = [item('x', 'a-ex', ['onExperian']), item('t', 'a-tu', ['onTransunion'], { itemType: 'charge_off' })];
    const undated = [{ ...reported('a-ex', 'experian'), dateOpened: null }, { ...reported('a-tu', 'transunion'), dateOpened: null }];
    const named = { t: row({ negativeItemId: 't', creditAccountId: 'a-tu', itemType: 'charge_off' }), x: row({ negativeItemId: 'x', creditAccountId: 'a-ex' }) };

    it.each([['t first', [named.t, named.x]], ['x first', [named.x, named.t]]])('charges each bureau once, by its own item and price, with %s', async (_label, rows) => {
      const { candidates } = await load(rows, [reported('a-ex', 'experian'), reported('a-tu', 'transunion')], split);
      const plan = planCleared(candidates);
      expect(plan.charges.map((charge) => [charge.bureau, charge.negativeItemId, charge.itemType, charge.amountCents]).sort()).toEqual([['experian', 'x', 'collection', 15000], ['transunion', 't', 'charge_off', 10000]]);
    });

    it('gives an account with no opened date one identity whichever item the letter names', async () => {
      for (const rows of [[named.t], [named.x], [named.t, named.x]]) {
        const plan = planCleared((await load(rows, undated, split)).candidates);
        expect(plan.charges.map((charge) => charge.tradelineIdentity).sort()).toEqual(['experian|item:x', 'transunion|item:t']);
        expect(plan.charges.every((charge) => charge.status === 'needs_review')).toBe(true);
      }
    });

    it('sees a charge recorded earlier against the other item, a rejected one included', async () => {
      const { candidates } = await load([named.x], undated, split);
      expect(charged(candidates, { existingIdentities: new Set(['experian|item:t', 'transunion|item:x']) })).toEqual([]);
    });
  });

  it('sends a bureau that reported the account but not as negative to review', async () => {
    const { candidates } = await load([row()], [reported('a-ex', 'experian'), reported('a-tu', 'transunion')], [item('n-1', 'a-ex', ['onExperian'])]);
    const plan = planCleared(candidates);
    expect(plan.charges.map((charge) => [charge.bureau, charge.status, JSON.parse(charge.matchSignals).reviewReason])).toEqual([['transunion', 'needs_review', 'not_negative_at_bureau'], ['experian', 'detected', undefined]]);
  });

  it('sends an account with two differently priced items at one bureau to review with distinct itemTypes in stored order', async () => {
    const { candidates } = await load([row()], [reported('a-ex', 'experian')], [
      item('n-1', 'a-ex'),
      item('n-2', 'a-ex', ['onExperian'], { itemType: 'collection' }),
      item('n-3', 'a-ex', ['onExperian'], { itemType: 'late_payment', source: 'manual' }),
    ]);
    expect(candidates[0].itemTypes).toEqual(['collection', 'late_payment']);
    const [charge] = planCleared(candidates, { prices: { deletion: { collection: 15000, late_payment: 7500, other: 10000 } } }).charges;
    expect([charge.status, JSON.parse(charge.matchSignals).reviewReason]).toEqual(['needs_review', 'item_types_disagree']);
    expect(JSON.parse(charge.matchSignals).typeChoices).toEqual([
      { itemType: 'collection', amountCents: 15000 },
      { itemType: 'late_payment', amountCents: 7500 },
    ]);

    // Single distinct type omits itemTypes on the candidate.
    const sameType = await load([row()], [reported('a-ex', 'experian')], [item('n-1', 'a-ex'), item('n-2', 'a-ex', ['onExperian'], { itemType: 'collection' })]);
    expect(sameType.candidates[0].itemTypes).toBeUndefined();
  });

  describe('an earlier company letter that cannot be billed', () => {
    const later = row({ disputeId: 'd-9', bureau: 'experian', escalationPath: 'bureau', disputeType: 'standard', methodology: 'factual', sentAt: new Date('2024-03-10') });
    const guards = { legacyCutoff: null, termsLockedAt: new Date('2024-02-01') };

    it('answered before the terms were locked does not hide a later dispute', async () => {
      const { candidates } = await load([row({ responseReceivedAt: new Date('2024-01-20') }), later], [reported('a-ex', 'experian')]);
      const plan = planCleared(candidates, { guards });
      expect(plan.charges).toMatchObject([{ disputeId: 'd-9', status: 'detected' }]);
      expect(plan.skipped).toEqual([]);
    });

    it('covered by a legacy invoice does not hide a later dispute', async () => {
      const { candidates } = await load([row({ responseReceivedAt: new Date('2024-01-20') }), later], [reported('a-ex', 'experian')]);
      expect(charged(candidates, { guards: { legacyCutoff: new Date('2024-01-31'), termsLockedAt: new Date('2024-01-01') } })).toEqual([['d-9', 'n-1', 'experian', 'detected']]);
    });

    it('sent before the terms and unanswered gives way to a later dispute that needs no review', async () => {
      const { candidates } = await load([row(), later], [reported('a-ex', 'experian')]);
      expect(charged(candidates, { guards })).toEqual([['d-9', 'n-1', 'experian', 'detected']]);
      expect(charged(candidates.slice(0, 1), { guards })).toEqual([['d-1', 'n-1', 'experian', 'needs_review']]);
    });
  });

  describe('a letter sent after an earlier one was answered deleted', () => {
    const bureauLetter = { bureau: 'experian', escalationPath: 'bureau', disputeType: 'standard', methodology: 'factual' };
    const removed = (o: object = {}) => row({ ...bureauLetter, outcome: 'deleted', responseReceivedAt: new Date('2024-02-20'), ...o });
    const after = (o: object = {}) => row({ ...bureauLetter, disputeId: 'd-9', round: 2, sentAt: new Date('2024-03-10'), ...o });
    const guards = { legacyCutoff: null, termsLockedAt: new Date('2024-02-01') };
    const ex = [reported('a-ex', 'experian')];

    it('leaves the charge with the earlier letter, even one sent before the terms', async () => {
      const { candidates } = await load([removed(), after()], ex);
      expect(charged(candidates, { guards })).toEqual([['d-1', 'n-1', 'experian', 'needs_review']]);
    });

    it('can still earn it when its own report, newer than the answer, listed the account', async () => {
      const { candidates } = await load([removed(), after()], ex);
      const relisted = candidates.map((entry) => (entry.disputeId === 'd-9' ? { ...entry, baselineReportDate: new Date('2024-03-01') } : entry));
      expect(charged(relisted, { guards })).toEqual([['d-9', 'n-1', 'experian', 'detected']]);
    });

    it('can still earn it when the earlier letter cannot: its report is undated, or its dates are crossed', async () => {
      expect(charged((await load([removed({ baselineReportDate: null }), after()], ex)).candidates, { guards })).toEqual([['d-9', 'n-1', 'experian', 'detected']]);
      const crossed = [removed({ sentAt: new Date('2024-02-20'), responseReceivedAt: new Date('2024-02-05') }), after({ sentAt: new Date('2024-02-10'), outcome: 'deleted', responseReceivedAt: new Date('2024-02-15') })];
      expect(charged((await load(crossed, ex)).candidates, { guards })).toHaveLength(1);
    });

    const inquiry = JSON.stringify({ items: [{ id: 'n-1' }, { id: 'inquiry-1' }] });
    it.each([
      ['a second account', [removed(), removed({ negativeItemId: 'n-2', creditAccountId: 'b-ex' })], [...ex, reported('b-ex', 'experian', 'k2')]],
      ['an account that could not be checked', [removed(), removed({ negativeItemId: 'n-2', creditAccountId: 'gone' })], ex],
      ['an inquiry', [removed({ letterContextSnapshot: inquiry })], ex],
      ['a second bureau', [row({ outcome: 'deleted', responseReceivedAt: new Date('2024-02-20') })], [...ex, reported('a-tu', 'transunion')]],
    ])('does not trust the answer when the earlier letter also covered %s', async (_name, letters, accounts) => {
      const { candidates } = await load([...letters, after()], accounts);
      expect(candidates.some((entry) => entry.answeredDeleted)).toBe(false);
      expect(charged(candidates, { guards })).toContainEqual(['d-9', 'n-1', 'experian', 'detected']);
    });

    it('trusts it when the snapshot lists two items stored for one account', async () => {
      const snapshot = JSON.stringify({ items: [{ id: 'n-1' }, { id: 'n-3' }] });
      const { candidates } = await load([removed({ letterContextSnapshot: snapshot })], ex, [item('n-1', 'a-ex'), item('n-3', 'a-ex')]);
      expect(candidates).toMatchObject([{ answeredDeleted: true }]);
    });
  });

  it('names a missing send date only for bureaus no dated letter covers', async () => {
    const dated = row({ disputeId: 'd-0', bureau: 'experian', escalationPath: 'bureau', disputeType: 'standard', methodology: 'factual' });
    const { skipped } = await load([dated, row({ sentAt: null })], [reported('a-ex', 'experian'), reported('a-tu', 'transunion')]);
    expect(skipped).toEqual([{ negativeItemId: 'n-1', bureau: 'transunion', reason: 'missing_send_date' }]);
  });

  it('keeps a missing send date until the account is charged, and always keeps a held baseline', async () => {
    const skips = [{ negativeItemId: 'n-1', bureau: 'experian' as const, reason: 'missing_send_date' as const }, { negativeItemId: 'n-1', bureau: 'experian' as const, reason: 'baseline_report_under_review' as const }];
    expect(withoutAnswered(skips, [])).toEqual(skips);
    expect(withoutAnswered(skips, [candidate({ bureau: 'equifax' })])).toEqual(skips);
    expect(withoutAnswered(skips, [candidate({ negativeItemId: 'n-7', siblingItemIds: ['n-1', 'n-7'] })])).toEqual([skips[1]]);
  });

  it('lists the readable accounts and counts the unreadable one, while a charge decision refuses', async () => {
    const rows = [row(), row({ negativeItemId: 'n-2', creditAccountId: 'b-ex' })];
    const accounts = [{ ...reported('a-ex', 'experian'), creditorName: 'v1:not-a-real-ciphertext' }, reported('b-ex', 'experian', 'k2')];
    const { pairs, skipped } = await load(rows, accounts);
    expect(pairs).toEqual([['d-1', 'n-2', 'experian']]);
    expect(skipped).toEqual([{ negativeItemId: 'n-1', bureau: 'experian', reason: 'billing_evidence_unreadable' }]);

    const { loadDisputeCandidates } = await import('@/lib/deletion-detection');
    const again = () => dbMock.select.mockReset().mockReturnValueOnce(queryChain(rows)).mockReturnValueOnce(queryChain(accounts)).mockReturnValueOnce(queryChain([item('n-1', 'a-ex'), item('n-2', 'b-ex')]));
    again();
    await expect(loadDisputeCandidates('d-1', 'e-1')).rejects.toThrow(/billing identity/i);
    again();
    await expect(loadDisputeCandidates('d-1', 'e-1', { negativeItemId: 'n-2', bureau: 'experian' })).resolves.toMatchObject([{ negativeItemId: 'n-2' }]);
  });

  it('checks a letter to a company against each bureau that reported the account, and no other', async () => {
    const { pairs, skipped } = await load([row()], [reported('a-ex', 'experian'), reported('a-tu', 'transunion'), reported('b-eq', 'equifax', 'other')]);
    expect(pairs).toEqual([['d-1', 'n-1', 'transunion'], ['d-1', 'n-1', 'experian']]);
    expect(skipped).toEqual([]);
  });

  describe('a report saved without a grouping key', () => {
    const ungrouped = (id: string, bureau: string, o: object = {}) => ({ ...reported(id, bureau), tradelineKey: null, ...o });

    it('finds the account at each bureau by its digits and month opened, or its creditor and month', async () => {
      const other = ungrouped('b-eq', 'equifax', { accountNumber: '****9999' });
      expect((await load([row()], [ungrouped('a-ex', 'experian'), ungrouped('a-tu', 'transunion'), other])).pairs).toEqual([['d-1', 'n-1', 'transunion'], ['d-1', 'n-1', 'experian']]);
      const hidden = { accountNumber: null };
      const unreadable = ungrouped('c-eq', 'equifax', { ...hidden, creditorName: 'v1:not-a-real-ciphertext' });
      expect((await load([row()], [ungrouped('a-ex', 'experian', hidden), ungrouped('a-tu', 'transunion', hidden), unreadable])).pairs).toEqual([['d-1', 'n-1', 'transunion'], ['d-1', 'n-1', 'experian']]);
    });

    it('sends a row matched only by likeness to review, and gives way to a letter that names that row', async () => {
      const accounts = [ungrouped('a-ex', 'experian'), ungrouped('b-tu', 'transunion', { creditorName: 'LVNV' })];
      const items = [item('n-1', 'a-ex', ['onExperian']), item('n-2', 'b-tu', ['onTransunion'])];
      const alone = planCleared((await load([row()], accounts, items)).candidates);
      expect(alone.charges.map((charge) => [charge.bureau, charge.status, JSON.parse(charge.matchSignals).reviewReason])).toEqual([['transunion', 'needs_review', 'joined_without_key'], ['experian', 'detected', undefined]]);
      const named = row({ disputeId: 'd-2', negativeItemId: 'n-2', creditAccountId: 'b-tu', bureau: 'transunion', escalationPath: 'bureau', disputeType: 'standard', methodology: 'factual', sentAt: new Date('2024-02-01') });
      expect(charged((await load([row(), named], accounts, items)).candidates)).toContainEqual(['d-2', 'n-2', 'transunion', 'detected']);
    });

    it('prefers a letter that names the row even when both went out before the terms', async () => {
      const accounts = [ungrouped('a-ex', 'experian'), ungrouped('b-tu', 'transunion', { creditorName: 'LVNV' })];
      const items = [item('n-1', 'a-ex', ['onExperian']), item('n-2', 'b-tu', ['onTransunion'])];
      const named = row({ disputeId: 'd-2', negativeItemId: 'n-2', creditAccountId: 'b-tu', bureau: 'transunion', escalationPath: 'bureau', disputeType: 'standard', methodology: 'factual', sentAt: new Date('2024-01-20') });
      const guards = { legacyCutoff: null, termsLockedAt: new Date('2024-02-01') };
      expect(charged((await load([row(), named], accounts, items)).candidates, { guards })).toContainEqual(['d-2', 'n-2', 'transunion', 'needs_review']);
    });

    it('trusts a letter that names both rows', async () => {
      const accounts = [ungrouped('a-ex', 'experian'), ungrouped('a-tu', 'transunion')];
      const items = [item('n-1', 'a-ex', ['onExperian']), item('n-2', 'a-tu', ['onTransunion'])];
      const both = [row(), row({ negativeItemId: 'n-2', creditAccountId: 'a-tu' })];
      for (const letters of [both, [...both].reverse()]) {
        expect(charged((await load(letters, accounts, items)).candidates).sort()).toEqual([['d-1', 'n-1', 'experian', 'detected'], ['d-1', 'n-2', 'transunion', 'detected']]);
      }
    });

    it('never joins rows whose visible digits differ', async () => {
      const accounts = [ungrouped('a-ex', 'experian', { accountNumber: '43121111' }), ungrouped('b-tu', 'transunion', { accountNumber: '98761111' })];
      expect((await load([row()], accounts)).pairs).toEqual([['d-1', 'n-1', 'experian']]);
    });

    it('does not guess when two rows of one bureau fit', async () => {
      expect((await load([row()], [ungrouped('a-ex', 'experian'), ungrouped('a-tu', 'transunion'), ungrouped('b-tu', 'transunion')])).pairs).toEqual([['d-1', 'n-1', 'experian']]);
    });
  });

  it('plans one charge for each bureau a company letter cleared, and none where the account is still reported', async () => {
    const { candidates } = await load([row()], [reported('a-ex', 'experian'), reported('a-tu', 'transunion'), reported('a-eq', 'equifax')]);
    const other = (bureau: string) => ({ id: `o-${bureau}`, bureau, creditorName: 'LVNV', originalCreditor: null, accountNumber: '****9999', accountType: 'collection', accountStatus: 'collection', dateOpened: new Date('2020-01-01'), balance: 9, isNegative: true });
    const still = { ...candidates.find((entry) => entry.bureau === 'equifax')!.baseline, id: 'p-eq' };
    const input = facts({
      proofReport: { id: 'r-2', bureau: 'combined', parseStatus: 'completed', parserReviewStatus: 'approved', reportDate: new Date('2024-03-01') },
      proofRows: [other('transunion'), other('experian'), other('equifax'), still], candidates,
    });
    const plan = planDetection(input);
    expect(plan.charges.map((charge) => charge.bureau)).toEqual(['transunion', 'experian']);
    expect(plan.skipped).toMatchObject([{ bureau: 'equifax', reason: 'still_present' }]);
    const again = planDetection({ ...input, existingIdentities: new Set(plan.charges.map((charge) => charge.tradelineIdentity)) });
    expect(again.charges).toEqual([]);
  });

  it('charges an account and bureau once, for the earliest letter, when a bureau dispute and a company letter both cover it', async () => {
    const bureauDispute = row({ disputeId: 'd-0', bureau: 'experian', escalationPath: 'bureau', disputeType: 'standard', methodology: 'factual', sentAt: new Date('2024-01-10') });
    const { candidates } = await load([bureauDispute, row()], [reported('a-ex', 'experian'), reported('a-tu', 'transunion')]);
    expect(charged(candidates)).toEqual([['d-0', 'n-1', 'experian', 'detected'], ['d-1', 'n-1', 'transunion', 'detected']]);
  });

  it('checks a combined letter for every account it lists', async () => {
    const combined = { disputeId: 'd-2', bureau: 'experian', escalationPath: 'bureau', disputeType: 'standard', methodology: 'factual' };
    const { pairs } = await load([row(combined), row({ ...combined, negativeItemId: 'n-2', creditAccountId: 'b-ex' })], [reported('a-ex', 'experian'), reported('b-ex', 'experian', 'k2')]);
    expect(pairs).toEqual([['d-2', 'n-1', 'experian'], ['d-2', 'n-2', 'experian']]);
  });

  it('ignores a secondary agency, and reports a company letter whose account no bureau reported', async () => {
    expect(await load([row({ bureau: 'lexisnexis', escalationPath: 'bureau', disputeType: 'standard', methodology: 'factual' })], [])).toMatchObject({ pairs: [], skipped: [] });
    expect((await load([row({ creditAccountId: null })], [reported('a-ex', 'experian')])).skipped).toEqual([{ negativeItemId: 'n-1', bureau: null, reason: 'baseline_row_not_found' }]);
  });

  it('checks a hand-entered account only at the bureaus staff recorded, always for review', async () => {
    const { candidates } = await load([row({ source: 'manual', creditAccountId: null, onEquifax: true })], []);
    expect(candidates).toMatchObject([{ bureau: 'equifax', manual: true }]);
  });

  it('never lets a combined letter cover an item it does not list, and claims the earliest letter sent', async () => {
    const chain = queryChain([]);
    dbMock.select.mockReset();
    dbMock.select.mockReturnValueOnce(chain);
    const { loadEngagementCandidates } = await import('@/lib/deletion-detection');
    await loadEngagementCandidates('e-1');
    const dialect = new PgDialect();
    const join = dialect.sqlToQuery(chain.innerJoin.mock.calls[0][1] as SQL).sql;
    expect(join).toContain('"disputes"."negative_item_id" is null and strpos("disputes"."letter_context_snapshot"');
    expect(dialect.sqlToQuery(chain.orderBy.mock.calls[0][0] as SQL).sql).toContain('"sent_at"');
  });
});

describe('unreadable billing evidence', () => {
  const corrupt = 'v1:not-a-real-ciphertext';
  const account = (o: object) => ({ id: 'a-1', bureau: 'experian', creditorName: 'MIDLAND', originalCreditor: null, accountNumber: null, accountType: 'collection',
    accountStatus: 'collection', paymentStatus: null, dateOpened: null, balance: 1, tradelineKey: 'k1', ...o });
  const disputeRow = { disputeId: 'd-1', negativeItemId: 'n-1', bureau: 'experian', round: 1, itemType: 'collection', creditAccountId: 'a-1', sentAt: new Date('2024-01-15'),
    responseReceivedAt: null, baselineReportId: 'r-1', baselineVersion: '10', baselineReviewStatus: 'approved', baselineReportDate: new Date('2024-01-01'), source: 'parsed', creditorName: 'MIDLAND', originalCreditor: null, amount: 1 };
  const events: Array<Record<string, unknown>> = [];
  beforeEach(() => {
    events.length = 0;
    dbMock.select.mockReset();
    // After the queries a test names: the baseline report's items.
    dbMock.select.mockReturnValue(queryChain([]));
    setServerLogSinkForTests((event) => events.push(event as unknown as Record<string, unknown>));
  });
  afterEach(() => setServerLogSinkForTests(undefined));

  it('ignores an unreadable row the candidate does not use', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([disputeRow]))
      .mockReturnValueOnce(queryChain([account({}), account({ id: 'a-2', bureau: 'transunion', tradelineKey: 'k2', creditorName: corrupt })]));
    const { loadDisputeCandidates } = await import('@/lib/deletion-detection');
    await expect(loadDisputeCandidates('d-1', 'e-1')).resolves.toMatchObject([{ baselineReportId: 'r-1', baseline: { id: 'a-1', creditorName: 'MIDLAND' } }]);
    expect(events.filter((event) => event.event === 'deletion_detection.billing_evidence_unreadable')).toEqual([]);
  });

  it('fails closed and names the report when the chosen baseline row is unreadable', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([disputeRow])).mockReturnValueOnce(queryChain([account({ creditorName: corrupt })]));
    const { loadDisputeCandidates } = await import('@/lib/deletion-detection');
    const { BillingEvidenceError } = await import('@/lib/billing-evidence');
    await expect(loadDisputeCandidates('d-1', 'e-1')).rejects.toBeInstanceOf(BillingEvidenceError);
    expect(events).toContainEqual(expect.objectContaining({ level: 'warn', event: 'deletion_detection.billing_evidence_unreadable', resourceId: 'r-1' }));
    expect(JSON.stringify(events)).not.toContain(corrupt);
  });

  it('skips a baseline whose re-parse is held for review, so no charge can cite it', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ ...disputeRow, baselineReviewStatus: 'rejected', baselineRawData: '{"ingestionPending":true,"parserReviewReason":"x"}' }]));
    const { loadDisputeCandidates } = await import('@/lib/deletion-detection');
    await expect(loadDisputeCandidates('d-1', 'e-1')).resolves.toEqual([]);
    // Only the dispute query ran: the held report's accounts were never read.
    expect(dbMock.select).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual(expect.objectContaining({ level: 'warn', event: 'deletion_detection.baseline_report_under_review', resourceId: 'r-1' }));
  });

  it('does not skip a legacy needs_review baseline that carries no hold marker', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ ...disputeRow, baselineReviewStatus: 'needs_review', baselineRawData: '{"summary":{},"accountCount":3}' }]))
      .mockReturnValueOnce(queryChain([account({})]));
    const { loadDisputeCandidates } = await import('@/lib/deletion-detection');
    await expect(loadDisputeCandidates('d-1', 'e-1')).resolves.toMatchObject([{ baselineReportId: 'r-1' }]);
    expect(events.filter((event) => event.event === 'deletion_detection.baseline_report_under_review')).toEqual([]);
  });

  it('does not skip an approved baseline even if the hold marker is still present', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ ...disputeRow, baselineReviewStatus: 'approved', baselineRawData: '{"ingestionPending":true}' }]))
      .mockReturnValueOnce(queryChain([account({})]));
    const { loadDisputeCandidates } = await import('@/lib/deletion-detection');
    await expect(loadDisputeCandidates('d-1', 'e-1')).resolves.toMatchObject([{ baselineReportId: 'r-1' }]);
  });

  describe('a sent-status dispute with no recorded send date', () => {
    const noSendDate = { ...disputeRow, sentAt: null };

    it('is never a candidate, and is reported as missing its send date rather than as an unchecked item', async () => {
      dbMock.select.mockReturnValueOnce(queryChain([noSendDate]))
        .mockReturnValueOnce(queryChain([noSendDate]))
        .mockReturnValueOnce(queryChain([noSendDate]));
      const { loadDisputeCandidates, disputeMissingSendDate, baselineUnderReview } = await import('@/lib/deletion-detection');
      await expect(loadDisputeCandidates('d-1', 'e-1')).resolves.toEqual([]);
      await expect(disputeMissingSendDate('d-1', 'e-1')).resolves.toBe(true);
      await expect(baselineUnderReview('d-1', 'e-1')).resolves.toBe(false);
      // No account rows were read for it: it is refused before any baseline is resolved.
      expect(dbMock.select).toHaveBeenCalledTimes(3);
    });

    it('is not reported as missing a send date when it is not a dispute of the engagement at all', async () => {
      dbMock.select.mockReturnValueOnce(queryChain([]));
      const { disputeMissingSendDate } = await import('@/lib/deletion-detection');
      await expect(disputeMissingSendDate('d-missing', 'e-1')).resolves.toBe(false);
    });

    it('keeps the held-baseline retry signal: a held baseline wins over the missing date', async () => {
      const held = { ...noSendDate, baselineReviewStatus: 'needs_review', baselineRawData: '{"ingestionPending":true}' };
      dbMock.select.mockReturnValueOnce(queryChain([held])).mockReturnValueOnce(queryChain([held]));
      const { loadDisputeCandidates, baselineUnderReview } = await import('@/lib/deletion-detection');
      await expect(loadDisputeCandidates('d-1', 'e-1')).resolves.toEqual([]);
      await expect(baselineUnderReview('d-1', 'e-1')).resolves.toBe(true);
    });
  });

  it('reports a held baseline as under review, and a missing dispute as not', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ ...disputeRow, baselineReviewStatus: 'needs_review', baselineRawData: '{"ingestionPending":true}' }]))
      .mockReturnValueOnce(queryChain([]));
    const { baselineUnderReview } = await import('@/lib/deletion-detection');
    await expect(baselineUnderReview('d-1', 'e-1')).resolves.toBe(true);
    await expect(baselineUnderReview('d-missing', 'e-1')).resolves.toBe(false);
  });

  it('logs and fails closed when a manual baseline is unreadable', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ ...disputeRow, source: 'manual', creditAccountId: null, creditorName: corrupt }]))
      .mockReturnValueOnce(queryChain([]));
    const { loadDisputeCandidates } = await import('@/lib/deletion-detection');
    const { BillingEvidenceError } = await import('@/lib/billing-evidence');
    await expect(loadDisputeCandidates('d-1', 'e-1')).rejects.toBeInstanceOf(BillingEvidenceError);
    expect(events).toContainEqual(expect.objectContaining({ level: 'warn', event: 'deletion_detection.billing_evidence_unreadable', resourceType: 'negative_item', resourceId: 'n-1' }));
    expect(JSON.stringify(events)).not.toContain(corrupt);
  });

  it('does not decode a newer report that cannot cover the requested bureau', async () => {
    const reports = [{ id: 'r-new', version: '2', bureau: 'transunion', reportDate: new Date('2024-05-01') }, { id: 'r-old', version: '1', bureau: 'experian', reportDate: new Date('2024-03-01') }];
    dbMock.select.mockReturnValueOnce(queryChain(reports)).mockReturnValueOnce(queryChain([account({})]));
    const { loadNewestCoveringReport } = await import('@/lib/deletion-detection');
    await expect(loadNewestCoveringReport('c1', 'experian')).resolves.toMatchObject({ id: 'r-old' });
    // Reports list plus the one Experian report's accounts: the TransUnion report's accounts were never read.
    expect(dbMock.select).toHaveBeenCalledTimes(2);
    expect(events).toEqual([]);
  });

  it('still fails closed on an unreadable row in a report that can cover the bureau', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'r-combined', version: '2', bureau: 'combined', reportDate: new Date('2024-05-01') }]))
      .mockReturnValueOnce(queryChain([account({ creditorName: corrupt })]));
    const { loadNewestCoveringReport } = await import('@/lib/deletion-detection');
    const { BillingEvidenceError } = await import('@/lib/billing-evidence');
    await expect(loadNewestCoveringReport('c1', 'experian')).rejects.toBeInstanceOf(BillingEvidenceError);
    expect(events).toContainEqual(expect.objectContaining({ event: 'deletion_detection.billing_evidence_unreadable', resourceId: 'r-combined' }));
  });

  it('keeps proof rows fail-closed, whatever their bureau, and names the report', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([account({ bureau: 'transunion', creditorName: corrupt })]));
    const { loadReportMatchRows } = await import('@/lib/deletion-detection');
    const { BillingEvidenceError } = await import('@/lib/billing-evidence');
    await expect(loadReportMatchRows('r-9')).rejects.toBeInstanceOf(BillingEvidenceError);
    expect(events).toContainEqual(expect.objectContaining({ level: 'warn', event: 'deletion_detection.billing_evidence_unreadable', resourceId: 'r-9' }));
  });
});
