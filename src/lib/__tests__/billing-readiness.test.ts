import { describe, expect, it } from 'vitest';
import {
  addCalendarMonths,
  decideInvoicePayable,
  describeBlocker,
  type PayableFacts,
} from '@/lib/billing-readiness';

const now = new Date('2027-06-01T12:00:00.000Z');
const unverified = { resultsVerificationReportDate: null, resultsVerifiedAt: null };

function facts(overrides: Partial<Omit<PayableFacts, 'engagement'>> & { engagement?: Partial<PayableFacts['engagement']> } = {}): PayableFacts {
  const { engagement, ...rest } = overrides;
  return {
    blockingGateChecks: [],
    hasServicesRenderedEvent: true,
    invoiceLines: null,
    serviceType: 'credit_restoration',
    engagementId: 'eng-1',
    now,
    ...rest,
    engagement: {
      status: 'active',
      closureReason: null,
      salesChannel: 'online',
      servicePeriodEndsAt: null,
      resultsAchievedAt: null,
      // Results verified by default, so only the test's subject blocks; the pay-per-delete tests clear these.
      resultsVerificationReportDate: new Date('2027-05-01T00:00:00.000Z'),
      resultsVerifiedAt: new Date('2027-05-02T00:00:00.000Z'),
      ...engagement,
    },
  };
}

function telemarketing(resultsAchievedAt: string, reportDate: string): PayableFacts {
  return facts({
    engagement: {
      salesChannel: 'telemarketing',
      servicePeriodEndsAt: new Date('2027-01-01T00:00:00.000Z'),
      resultsAchievedAt: new Date(resultsAchievedAt),
      resultsVerificationReportDate: new Date(reportDate),
      resultsVerifiedAt: new Date('2027-05-01T00:00:00.000Z'),
    },
  });
}

describe('addCalendarMonths', () => {
  it('keeps the day of month when the target month is long enough', () => {
    expect(addCalendarMonths(new Date('2026-01-15T18:30:00.000Z'), 6).toISOString()).toBe('2026-07-15T00:00:00.000Z');
  });

  it('clamps Aug 31 to Feb 28 in a common year and Feb 29 in a leap year', () => {
    expect(addCalendarMonths(new Date('2026-08-31T00:00:00.000Z'), 6).toISOString()).toBe('2027-02-28T00:00:00.000Z');
    expect(addCalendarMonths(new Date('2027-08-31T00:00:00.000Z'), 6).toISOString()).toBe('2028-02-29T00:00:00.000Z');
  });

  it('clamps Dec 31 to Jun 30 across a year boundary', () => {
    expect(addCalendarMonths(new Date('2026-12-31T00:00:00.000Z'), 6).toISOString()).toBe('2027-06-30T00:00:00.000Z');
  });
});

describe('decideInvoicePayable', () => {
  it('is payable for an online sale with a passed gate and a services-rendered event', () => {
    expect(decideInvoicePayable(facts())).toEqual({ payable: true });
  });

  it('blocks on open gate checks and a missing services-rendered event together', () => {
    expect(decideInvoicePayable(facts({
      blockingGateChecks: ['fee_terms_disclosed'],
      hasServicesRenderedEvent: false,
    }))).toEqual({
      payable: false,
      blockers: [
        { kind: 'compliance_gate', blockingChecks: ['fee_terms_disclosed'] },
        { kind: 'no_services_rendered' },
      ],
    });
  });

  it('reports a closed engagement with no service as closed without service', () => {
    expect(decideInvoicePayable(facts({
      hasServicesRenderedEvent: false,
      engagement: { status: 'closed' },
    }))).toEqual({ payable: false, blockers: [{ kind: 'engagement_closed_without_service' }] });
  });

  it('stays payable for an engagement that closed normally after services were rendered', () => {
    for (const status of ['closed', 'superseded'] as const) {
      expect(decideInvoicePayable(facts({ hasServicesRenderedEvent: true, engagement: { status, closureReason: 'completed' } })))
        .toEqual({ payable: true });
      expect(decideInvoicePayable(facts({ hasServicesRenderedEvent: true, engagement: { status, closureReason: null } })))
        .toEqual({ payable: true });
    }
  });

  it('is not payable once the client cancelled, even with a services-rendered event and a passing gate', () => {
    expect(decideInvoicePayable(facts({ hasServicesRenderedEvent: true, engagement: { status: 'closed', closureReason: 'cancelled_by_client' } })))
      .toEqual({ payable: false, blockers: [{ kind: 'engagement_cancelled_by_client' }] });
  });

  it('blocks while the sales channel is unknown', () => {
    expect(decideInvoicePayable(facts({ engagement: { salesChannel: null } })))
      .toEqual({ payable: false, blockers: [{ kind: 'sales_channel_unknown' }] });
  });

  it('blocks a telemarketing sale with nothing recorded and lists every reason', () => {
    expect(decideInvoicePayable(facts({ engagement: { salesChannel: 'telemarketing' } }))).toEqual({
      payable: false,
      blockers: [{
        kind: 'telemarketing_results_unverified',
        reasons: ['service_period_not_recorded', 'results_not_recorded'],
        earliestReportDate: null,
      }],
    });
  });

  it('blocks a telemarketing sale until the service period has ended', () => {
    const decision = decideInvoicePayable(facts({
      engagement: {
        salesChannel: 'telemarketing',
        servicePeriodEndsAt: now,
        resultsAchievedAt: new Date('2026-06-01T00:00:00.000Z'),
        resultsVerificationReportDate: new Date('2026-12-01T00:00:00.000Z'),
      },
    }));
    expect(decision).toEqual({
      payable: false,
      blockers: [{
        kind: 'telemarketing_results_unverified',
        reasons: ['service_period_not_ended'],
        earliestReportDate: new Date('2026-12-01T00:00:00.000Z'),
      }],
    });
  });

  it('blocks a verifying report dated the day before six calendar months and allows the day of', () => {
    expect(decideInvoicePayable(telemarketing('2026-03-15T14:00:00.000Z', '2026-09-14T00:00:00.000Z'))).toEqual({
      payable: false,
      blockers: [{
        kind: 'telemarketing_results_unverified',
        reasons: ['verification_report_too_early'],
        earliestReportDate: new Date('2026-09-15T00:00:00.000Z'),
      }],
    });
    expect(decideInvoicePayable(telemarketing('2026-03-15T14:00:00.000Z', '2026-09-15T00:00:00.000Z')))
      .toEqual({ payable: true });
  });

  it('applies the month-end clamp at the telemarketing boundary', () => {
    expect(decideInvoicePayable(telemarketing('2026-08-31T00:00:00.000Z', '2027-02-27T00:00:00.000Z')))
      .toMatchObject({ payable: false, blockers: [{ reasons: ['verification_report_too_early'] }] });
    expect(decideInvoicePayable(telemarketing('2026-08-31T00:00:00.000Z', '2027-02-28T00:00:00.000Z')))
      .toEqual({ payable: true });
  });

  it('blocks pay-per-delete fees until a verifying report is recorded', () => {
    expect(decideInvoicePayable(facts({ engagement: unverified })))
      .toEqual({ payable: false, blockers: [{ kind: 'pay_per_delete_results_unverified' }] });
    expect(decideInvoicePayable(facts({
      engagement: {
        resultsVerificationReportDate: new Date('2027-05-01T00:00:00.000Z'),
        resultsVerifiedAt: new Date('2027-05-02T00:00:00.000Z'),
      },
    }))).toEqual({ payable: true });
  });
});

describe('describeBlocker', () => {
  it('names the earliest acceptable report date for the telemarketing lock', () => {
    expect(describeBlocker({
      kind: 'telemarketing_results_unverified',
      reasons: ['verification_report_too_early'],
      earliestReportDate: new Date('2026-09-15T00:00:00.000Z'),
    })).toBe(
      'Telemarketed credit repair cannot be billed yet: the verifying credit report is dated less than 6 months after the results. The verifying report must be dated 2026-09-15 or later.',
    );
  });
});

describe('pay-per-delete with invoice lines', () => {
  type Line = NonNullable<PayableFacts['invoiceLines']>[number];
  const del = (lineId: string, chargeStatus: Line['chargeStatus'], chargeInvoiceLineItemId: string | null = lineId, chargeEngagementId: string | null = 'eng-1'): Line =>
    ({ lineId, kind: 'deletion', chargeStatus, chargeInvoiceLineItemId, chargeEngagementId });
  const other = (kind: Line['kind'], chargeStatus: Line['chargeStatus'] = null): Line =>
    ({ lineId: `${kind}-line`, kind, chargeStatus, chargeInvoiceLineItemId: null, chargeEngagementId: null });
  const ppd = (invoiceLines: PayableFacts['invoiceLines'], extra: Partial<PayableFacts> = {}): PayableFacts =>
    facts({ invoiceLines, ...extra, engagement: { ...unverified, ...extra.engagement } });
  const lineBlocked = { payable: false, blockers: [{ kind: 'pay_per_delete_line_unverified' }] };
  const resultsBlocked = { payable: false, blockers: [{ kind: 'pay_per_delete_results_unverified' }] };

  it('is payable when every deletion line is verified or invoiced by its own line, without the engagement-level date', () => {
    expect(decideInvoicePayable(ppd([del('a', 'verified', null), del('b', 'invoiced', 'b')]))).toEqual({ payable: true });
  });

  it('blocks when any deletion line points to an unverified charge', () => {
    expect(decideInvoicePayable(ppd([del('a', 'verified'), del('b', 'detected')]))).toEqual(lineBlocked);
  });

  it('keeps a partly paid invoice collectable after one of its charges is reversed', () => {
    expect(decideInvoicePayable(ppd([del('a', 'reversed', 'a'), del('b', 'invoiced', 'b')]))).toEqual({ payable: true });
  });

  it('blocks a reversed charge bound to another line', () => {
    expect(decideInvoicePayable(ppd([del('a', 'reversed', 'other-line')]))).toEqual(lineBlocked);
  });

  it('blocks a charge invoiced through a different line', () => {
    expect(decideInvoicePayable(ppd([del('a', 'invoiced', 'someone-elses-line')]))).toEqual(lineBlocked);
    expect(decideInvoicePayable(ppd([del('a', 'invoiced', null)]))).toEqual(lineBlocked);
  });

  it('blocks a charge that belongs to another engagement, verified or invoiced', () => {
    expect(decideInvoicePayable(ppd([del('a', 'verified', null, 'eng-other')]))).toEqual(lineBlocked);
    expect(decideInvoicePayable(ppd([del('a', 'invoiced', 'a', 'eng-other')]))).toEqual(lineBlocked);
    expect(decideInvoicePayable(ppd([del('a', 'verified', null, null)]))).toEqual(lineBlocked);
  });

  it('passes a verified charge from the engagement being decided', () => {
    expect(decideInvoicePayable(ppd([del('a', 'verified', null, 'eng-1')]))).toEqual({ payable: true });
  });

  it('blocks a deletion line with no charge', () => {
    expect(decideInvoicePayable(ppd([del('a', null, null)]))).toEqual(lineBlocked);
  });

  it('blocks a line invoice with no deletion line', () => {
    expect(decideInvoicePayable(ppd([other('reinsertion_credit', 'reversed')]))).toEqual(lineBlocked);
  });

  it('keeps the engagement-level check for legacy-only invoices', () => {
    expect(decideInvoicePayable(ppd([other('legacy')]))).toEqual(resultsBlocked);
  });

  it('keeps the engagement-level check when a legacy line is mixed with line-based lines', () => {
    expect(decideInvoicePayable(ppd([other('legacy'), del('a', 'verified')]))).toEqual(resultsBlocked);
  });

  it('keeps the engagement-level check when no invoice is given', () => {
    expect(decideInvoicePayable(ppd(null))).toEqual(resultsBlocked);
  });

  it('still blocks line-based pay-per-delete on the gate, services-rendered and telemarketing checks', () => {
    const decision = decideInvoicePayable(ppd([del('a', 'verified')], {
      blockingGateChecks: ['fee_terms_disclosed'],
      hasServicesRenderedEvent: false,
      engagement: { ...facts().engagement, salesChannel: 'telemarketing' },
    }));
    if (decision.payable) throw new Error('expected blocked');
    expect(decision.blockers.map((b) => b.kind)).toEqual(['compliance_gate', 'no_services_rendered', 'telemarketing_results_unverified']);
  });

  it('enforces the per-deletion lock for every credit_restoration engagement, with no fee model to bypass it', () => {
    const decided = facts({ invoiceLines: [del('a', 'detected')] });
    expect('feeModel' in decided).toBe(false);
    expect(decideInvoicePayable(decided)).toEqual(lineBlocked);
    expect(decideInvoicePayable(facts({ invoiceLines: [], engagement: unverified }))).toEqual(resultsBlocked);
  });

  it('describes the line blocker', () => {
    expect(describeBlocker({ kind: 'pay_per_delete_line_unverified' })).toMatch(/verified by staff/);
  });

  describe('credit audit engagements', () => {
    const audit = (extra: Partial<PayableFacts> = {}) =>
      ppd([other('credit_audit')], { serviceType: 'credit_audit', ...extra });

    it('is payable on the audit-delivered event without the per-deletion lock', () => {
      expect(decideInvoicePayable(audit())).toEqual({ payable: true });
    });

    it('is blocked by the engagement-level blocker, not the line blocker, when the event is missing', () => {
      expect(decideInvoicePayable(audit({ hasServicesRenderedEvent: false })))
        .toEqual({ payable: false, blockers: [{ kind: 'no_services_rendered' }] });
    });
  });
});
