import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTableName, type Table } from 'drizzle-orm';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  insert: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('@/db/client', () => ({ db: dbMock }));

const now = new Date('2026-03-10T12:00:00.000Z');

function queueLoad(overrides: {
  engagement?: unknown[];
  agreement?: unknown[];
  /** The client's active engagements, read only when no fee terms link a signed agreement. */
  activeEngagements?: unknown[];
  /** The client's legacy (no fee terms) signed agreement, read only when this is the sole active engagement. */
  legacyAgreement?: unknown[];
  /** Fee terms rows of this engagement (any status), read only for a sole active engagement. Default none. */
  engagementFeeTerms?: unknown[];
  disclosures?: unknown[];
  identityDocuments?: unknown[];
  firstEvent?: unknown[];
  payments?: unknown[];
} = {}) {
  const engagement = overrides.engagement ?? [{ clientId: 'client-1', clientUserId: 'user-1', createdAt: new Date('2026-01-01T00:00:00.000Z') }];
  dbMock.select.mockReturnValueOnce(queryChain(engagement));
  if (engagement.length === 0) return;
  const agreement = overrides.agreement ?? [{
    id: 'agreement-1',
    cancellationDeadline: new Date('2026-03-05T00:00:00.000Z'),
    cancelledAt: null,
    feeTermsSnapshot: 'Standard plan',
  }];
  dbMock.select.mockReturnValueOnce(queryChain(agreement));
  let resolved = agreement;
  if (agreement.length === 0) {
    const active = overrides.activeEngagements ?? [];
    dbMock.select.mockReturnValueOnce(queryChain(active));
    const createdAt = (engagement[0] as { createdAt: Date | null }).createdAt;
    if (active.length === 1 && (active[0] as { id: string }).id === 'engagement-1' && createdAt) {
      const terms = overrides.engagementFeeTerms ?? [];
      dbMock.select.mockReturnValueOnce(queryChain(terms));
      if (terms.length === 0) {
        resolved = overrides.legacyAgreement ?? [];
        dbMock.select.mockReturnValueOnce(queryChain(resolved));
      }
    }
  }
  if (resolved.length > 0) {
    dbMock.select.mockReturnValueOnce(queryChain(overrides.disclosures ?? [{ acknowledged: true }]));
  }
  dbMock.select
    .mockReturnValueOnce(queryChain(overrides.identityDocuments ?? [
      { fileType: 'government_id', reviewStatus: 'accepted' },
      { fileType: 'proof_of_address', reviewStatus: 'accepted' },
    ]))
    .mockReturnValueOnce(queryChain(overrides.firstEvent ?? []))
    .mockReturnValueOnce(queryChain(overrides.payments ?? []));
}

describe('loadComplianceGateFacts', () => {
  beforeEach(() => vi.resetAllMocks());

  it('builds the document checklist from accepted client documents', async () => {
    const { loadComplianceGateFacts } = await import('@/lib/compliance-gate-sync');
    queueLoad();

    expect(await loadComplianceGateFacts('engagement-1')).toEqual({
      clientUserId: 'user-1',
      signedAgreement: {
        cancellationDeadline: new Date('2026-03-05T00:00:00.000Z'),
        cancelledAt: null,
        feeTermsSnapshot: 'Standard plan',
        disclosures: [{ acknowledged: true }],
      },
      documentChecklist: [
        { key: 'identity_document', label: 'Identity document', completed: true },
        { key: 'proof_of_address', label: 'Proof of address', completed: true },
      ],
      firstServicesRenderedAt: null,
      paymentReceivedAts: [],
    });
  });

  it('reads documents from the one documents table only', async () => {
    const { loadComplianceGateFacts } = await import('@/lib/compliance-gate-sync');
    queueLoad({ agreement: [] });

    await loadComplianceGateFacts('engagement-1');

    const tables = dbMock.select.mock.results
      .map((result) => (result.value as { from: ReturnType<typeof vi.fn> }).from.mock.calls[0]?.[0])
      .map((table) => (table ? getTableName(table as Table) : undefined));
    expect(tables).toContain('client_identity_documents');
    expect(tables).not.toContain('client_documents');
  });

  it('sorts agreements with no signed date after dated ones, so a dateless row never outranks a dated one', async () => {
    const { loadComplianceGateFacts } = await import('@/lib/compliance-gate-sync');
    queueLoad();
    await loadComplianceGateFacts('engagement-1');
    const agreementQuery = dbMock.select.mock.results[1].value as { orderBy: ReturnType<typeof vi.fn> };
    const order = agreementQuery.orderBy.mock.calls[0][0];
    const { PgDialect } = await import('drizzle-orm/pg-core');
    expect(new PgDialect().sqlToQuery(order).sql).toMatch(/"signed_at" desc nulls last/);
  });

  it("loads the engagement's OWN agreement through its fee terms, never the client's newest signed one", async () => {
    const { loadComplianceGateFacts } = await import('@/lib/compliance-gate-sync');
    queueLoad();
    await loadComplianceGateFacts('engagement-1');
    const agreementQuery = dbMock.select.mock.results[1].value as { from: ReturnType<typeof vi.fn>; innerJoin: ReturnType<typeof vi.fn>; where: ReturnType<typeof vi.fn> };
    expect(getTableName(agreementQuery.from.mock.calls[0][0] as Table)).toBe('client_fee_terms');
    expect(getTableName(agreementQuery.innerJoin.mock.calls[0][0] as Table)).toBe('client_agreements');
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const where = new PgDialect().sqlToQuery(agreementQuery.where.mock.calls[0][0]);
    expect(where.sql).toMatch(/"client_fee_terms"."service_engagement_id" = \$1/);
    // No fee-terms status filter: a revision that superseded the signed terms must not hide the signed agreement.
    expect(where.sql).not.toMatch(/"client_fee_terms"."status"/);
    expect(where.sql).toMatch(/"client_agreements"."status" = \$3/);
    expect(where.params).toEqual(['engagement-1', 'client-1', 'signed']);
  });

  it('fails every agreement check for a cancelled restoration engagement even when the client has an older signed audit agreement', async () => {
    const { syncComplianceGate } = await import('@/lib/compliance-gate-sync');
    // The restoration engagement's own agreement is cancelled, so the engagement-scoped query finds no signed
    // agreement; the older credit-audit agreement belongs to another engagement and is never consulted.
    queueLoad({ agreement: [] });
    dbMock.select.mockReturnValueOnce(queryChain([]));
    const insertChain = queryChain(undefined);
    dbMock.insert.mockReturnValue(insertChain);

    await syncComplianceGate('restoration-engagement', now);

    const rows = insertChain.values.mock.calls[0][0] as Array<{ checkKey: string; passed: boolean }>;
    const passed = (key: string) => rows.find((row) => row.checkKey === key)?.passed;
    for (const key of ['service_agreement_signed', 'croa_disclosure_acknowledged', 'cancellation_deadline_calculated', 'cancellation_window_complete', 'fee_terms_disclosed']) {
      expect(passed(key), key).toBe(false);
    }
  });

  it('still finds the signed agreement after a fee-terms revision left a draft as the current terms (revise then collect)', async () => {
    const { loadComplianceGateFacts } = await import('@/lib/compliance-gate-sync');
    queueLoad();
    const facts = await loadComplianceGateFacts('engagement-1');
    expect(facts?.signedAgreement?.feeTermsSnapshot).toBe('Standard plan');
    // The lookup is not limited to current terms: it reads every fee-terms row of the engagement.
    const agreementQuery = dbMock.select.mock.results[1].value as { where: ReturnType<typeof vi.fn> };
    const { PgDialect } = await import('drizzle-orm/pg-core');
    expect(new PgDialect().sqlToQuery(agreementQuery.where.mock.calls[0][0]).sql).not.toMatch(/superseded|"client_fee_terms"."status"/);
  });

  it('legacy agreement (no fee terms) satisfies the checks for the client\'s only active engagement', async () => {
    const { loadComplianceGateFacts } = await import('@/lib/compliance-gate-sync');
    queueLoad({
      agreement: [],
      activeEngagements: [{ id: 'engagement-1' }],
      legacyAgreement: [{ id: 'legacy-1', signedAt: new Date('2026-02-01T00:00:00.000Z'), cancellationDeadline: new Date('2026-02-05T00:00:00.000Z'), cancelledAt: null, feeTermsSnapshot: 'Legacy plan' }],
    });
    const facts = await loadComplianceGateFacts('engagement-1');
    expect(facts?.signedAgreement).toMatchObject({ feeTermsSnapshot: 'Legacy plan', cancelledAt: null });
    // The fallback query only returns agreements that are signed and not linked to any fee terms.
    const legacyQuery = dbMock.select.mock.results[4].value as { where: ReturnType<typeof vi.fn> };
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const where = new PgDialect().sqlToQuery(legacyQuery.where.mock.calls[0][0]);
    expect(where.sql).toMatch(/"client_agreements"."status" = /);
    expect(where.sql).toMatch(/not exists/i);
    expect(where.params).toEqual(['client-1', 'signed']);
  });

  it('legacy agreement never satisfies an engagement when the client has two active engagements', async () => {
    const { loadComplianceGateFacts } = await import('@/lib/compliance-gate-sync');
    queueLoad({ agreement: [], activeEngagements: [{ id: 'engagement-1' }, { id: 'engagement-2' }] });
    expect((await loadComplianceGateFacts('engagement-1'))?.signedAgreement).toBeNull();
  });

  it('legacy agreement does not apply to an engagement that is not the client\'s sole active one', async () => {
    const { loadComplianceGateFacts } = await import('@/lib/compliance-gate-sync');
    queueLoad({ agreement: [], activeEngagements: [{ id: 'another-engagement' }] });
    expect((await loadComplianceGateFacts('engagement-1'))?.signedAgreement).toBeNull();
  });

  const legacy = (signedAt: string) => [{ id: 'legacy-1', signedAt: new Date(signedAt), cancellationDeadline: new Date('2026-02-05T00:00:00.000Z'), cancelledAt: null, feeTermsSnapshot: 'Legacy plan' }];

  it('legacy agreement signed on or after the engagement was created passes for a sole active engagement with no fee terms', async () => {
    const { loadComplianceGateFacts } = await import('@/lib/compliance-gate-sync');
    queueLoad({ agreement: [], activeEngagements: [{ id: 'engagement-1' }], legacyAgreement: legacy('2026-01-01T00:00:00.000Z') });
    expect((await loadComplianceGateFacts('engagement-1'))?.signedAgreement).toMatchObject({ feeTermsSnapshot: 'Legacy plan' });
  });

  it('legacy agreement signed BEFORE the engagement was created never applies (a newer engagement cannot borrow it)', async () => {
    const { loadComplianceGateFacts } = await import('@/lib/compliance-gate-sync');
    queueLoad({ agreement: [], activeEngagements: [{ id: 'engagement-1' }], legacyAgreement: legacy('2025-12-31T23:59:59.000Z') });
    expect((await loadComplianceGateFacts('engagement-1'))?.signedAgreement).toBeNull();
  });

  it('no fallback when the engagement creation time is unknown', async () => {
    const { loadComplianceGateFacts } = await import('@/lib/compliance-gate-sync');
    queueLoad({
      engagement: [{ clientId: 'client-1', clientUserId: 'user-1', createdAt: null }],
      agreement: [], activeEngagements: [{ id: 'engagement-1' }], legacyAgreement: legacy('2026-02-01T00:00:00.000Z'),
    });
    expect((await loadComplianceGateFacts('engagement-1'))?.signedAgreement).toBeNull();
  });

  it.each(['draft', 'pending_signature', 'signed'])('no fallback when the engagement has a %s fee terms row (unsigned or draft terms must be completed, not papered over)', async (status) => {
    const { loadComplianceGateFacts } = await import('@/lib/compliance-gate-sync');
    queueLoad({
      agreement: [], activeEngagements: [{ id: 'engagement-1' }],
      engagementFeeTerms: [{ id: 'terms-1', status }], legacyAgreement: legacy('2026-02-01T00:00:00.000Z'),
    });
    expect((await loadComplianceGateFacts('engagement-1'))?.signedAgreement).toBeNull();
  });

  it('tells staff why the legacy fallback was refused when the client has several active engagements', async () => {
    const { loadComplianceGateFacts } = await import('@/lib/compliance-gate-sync');
    const { deriveComplianceGateChecks } = await import('@/lib/compliance-gate');
    queueLoad({ agreement: [], activeEngagements: [{ id: 'engagement-1' }, { id: 'engagement-2' }] });
    const facts = await loadComplianceGateFacts('engagement-1');
    expect(facts?.legacyFallbackBlocked).toBe('multiple_active_engagements');
    const agreementCheck = deriveComplianceGateChecks(facts!, now).find((check) => check.checkKey === 'service_agreement_signed');
    expect(agreementCheck).toMatchObject({ passed: false, notes: expect.stringMatching(/several active engagements/) });
  });

  it('returns null for an unknown engagement', async () => {
    const { loadComplianceGateFacts } = await import('@/lib/compliance-gate-sync');
    queueLoad({ engagement: [] });

    expect(await loadComplianceGateFacts('missing')).toBeNull();
  });
});

describe('syncComplianceGate', () => {
  beforeEach(() => vi.resetAllMocks());

  it('upserts every derived check on (engagement_id, check_key) and returns the stored rows', async () => {
    const { syncComplianceGate } = await import('@/lib/compliance-gate-sync');
    queueLoad({
      agreement: [],
      payments: [{ receivedAt: new Date('2026-03-01T00:00:00.000Z') }],
    });
    const stored = [{ checkKey: 'onboarding_review_complete', passed: true, checkedAt: now, notes: 'ok' }];
    dbMock.select.mockReturnValueOnce(queryChain(stored));
    const insertChain = queryChain(undefined);
    dbMock.insert.mockReturnValue(insertChain);

    const result = await syncComplianceGate('engagement-1', now);

    expect(result).toBe(stored);
    const rows = insertChain.values.mock.calls[0][0] as Array<{ engagementId: string; checkKey: string; passed: boolean; notes: string | null }>;
    expect(rows.map((row) => [row.checkKey, row.passed])).toEqual([
      ['client_identity_linked', true],
      ['service_agreement_signed', false],
      ['croa_disclosure_acknowledged', false],
      ['cancellation_deadline_calculated', false],
      ['cancellation_window_complete', false],
      ['identity_document_uploaded', true],
      ['proof_of_address_uploaded', true],
      ['fee_terms_disclosed', false],
      ['no_upfront_payment_collected', false],
    ]);
    expect(rows.every((row) => row.engagementId === 'engagement-1')).toBe(true);
    expect(rows.find((row) => row.checkKey === 'no_upfront_payment_collected')?.notes)
      .toBe('A payment was received before services were rendered');

    const conflict = insertChain.onConflictDoUpdate.mock.calls[0][0] as { target: Array<{ name: string }> };
    expect(conflict.target.map((column) => column.name)).toEqual(['engagement_id', 'check_key']);
  });

  it('syncComplianceGateStatus also says whether the engagement is inside the Cancellation Window', async () => {
    const { syncComplianceGateStatus } = await import('@/lib/compliance-gate-sync');
    const readRows = (deadline: string) => {
      queueLoad({ agreement: [{ id: 'agreement-1', signedAt: new Date('2026-03-02T00:00:00.000Z'), cancellationDeadline: new Date(deadline), cancelledAt: null, feeTermsSnapshot: 'Standard plan' }] });
      dbMock.select.mockReturnValueOnce(queryChain([{ checkKey: 'service_agreement_signed', passed: true, checkedAt: now, notes: null }]));
      dbMock.insert.mockReturnValue(queryChain(undefined));
    };
    readRows('2026-03-12T00:00:00.000Z');
    expect(await syncComplianceGateStatus('engagement-1', now)).toMatchObject({ inCancellationWindow: true });
    readRows('2026-03-05T00:00:00.000Z');
    expect(await syncComplianceGateStatus('engagement-1', now)).toMatchObject({ inCancellationWindow: false });
  });

  it('syncComplianceGateStatus returns null for an unknown engagement', async () => {
    const { syncComplianceGateStatus } = await import('@/lib/compliance-gate-sync');
    queueLoad({ engagement: [] });
    expect(await syncComplianceGateStatus('missing', now)).toBeNull();
  });

  it('writes nothing for an unknown engagement', async () => {
    const { syncComplianceGate } = await import('@/lib/compliance-gate-sync');
    queueLoad({ engagement: [] });

    expect(await syncComplianceGate('missing', now)).toBeNull();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });
});

describe('proof_of_address_uploaded', () => {
  beforeEach(() => vi.resetAllMocks());

  async function proofOfAddressPassed(reviewStatus: string): Promise<boolean | undefined> {
    const { syncComplianceGate } = await import('@/lib/compliance-gate-sync');
    queueLoad({
      agreement: [],
      identityDocuments: [
        { fileType: 'government_id', reviewStatus: 'accepted' },
        { fileType: 'proof_of_address', reviewStatus },
      ],
    });
    dbMock.select.mockReturnValueOnce(queryChain([]));
    const insertChain = queryChain(undefined);
    dbMock.insert.mockReturnValue(insertChain);

    await syncComplianceGate('engagement-1', now);

    const rows = insertChain.values.mock.calls[0][0] as Array<{ checkKey: string; passed: boolean }>;
    return rows.find((row) => row.checkKey === 'proof_of_address_uploaded')?.passed;
  }

  it('does not pass on a proof of address still pending review', async () => {
    expect(await proofOfAddressPassed('pending_review')).toBe(false);
  });

  it('does not pass on a rejected proof of address', async () => {
    expect(await proofOfAddressPassed('rejected')).toBe(false);
  });

  it('passes on an accepted proof of address', async () => {
    expect(await proofOfAddressPassed('accepted')).toBe(true);
  });
});

describe('attestComplianceGateCheck', () => {
  beforeEach(() => vi.resetAllMocks());

  it('upserts the attested row and logs admin activity in one transaction', async () => {
    const { attestComplianceGateCheck } = await import('@/lib/compliance-gate-sync');
    const gateInsert = queryChain(undefined);
    const activityInsert = queryChain(undefined);
    const tx = { insert: vi.fn().mockReturnValueOnce(gateInsert).mockReturnValueOnce(activityInsert) };
    dbMock.transaction.mockImplementation(async (callback: (executor: typeof tx) => Promise<void>) => callback(tx));

    await attestComplianceGateCheck({
      engagementId: 'engagement-1',
      checkKey: 'onboarding_review_complete',
      passed: true,
      notes: 'Reviewed file',
      actorUserId: 'staff-1',
      now,
    });

    expect(gateInsert.values).toHaveBeenCalledWith(expect.objectContaining({
      engagementId: 'engagement-1',
      checkKey: 'onboarding_review_complete',
      passed: true,
      notes: 'Reviewed file',
      checkedAt: now,
    }));
    expect(activityInsert.values).toHaveBeenCalledWith(expect.objectContaining({
      actorUserId: 'staff-1',
      action: 'compliance_gate.attest',
      subjectType: 'service_engagement',
      subjectId: 'engagement-1',
      metadata: JSON.stringify({ check_key: 'onboarding_review_complete', passed: true }),
    }));
  });
});
