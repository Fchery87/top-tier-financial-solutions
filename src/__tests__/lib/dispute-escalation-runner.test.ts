import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  update: vi.fn(),
  insert: vi.fn(),
}));

const setSettingMock = vi.hoisted(() => vi.fn());
const decideEscalationMock = vi.hoisted(() => vi.fn());
const loadDisputeChainMock = vi.hoisted(() => vi.fn());
const buildEscalationPlanMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/letter-findings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-findings')>()),
  loadLetterFindings: async () => [],
}));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/settings-service', () => ({ upsertJsonSetting: setSettingMock }));
vi.mock('@/lib/dispute-escalation-decision', () => ({
  decideEscalation: decideEscalationMock,
  loadDisputeChain: loadDisputeChainMock,
}));
vi.mock('@/lib/ai-letter-generator', () => ({ generateUniqueDisputeLetter: vi.fn() }));
vi.mock('@/lib/letter-generation-library', () => ({ selectLibraryForGeneration: vi.fn() }));
vi.mock('@/lib/dispute-draft-generator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dispute-draft-generator')>()),
  persistGeneratedDisputeDraft: vi.fn(),
}));
vi.mock('@/lib/dispute-automation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dispute-automation')>()),
  buildEscalationPlan: buildEscalationPlanMock,
}));

function query(result: unknown[]) {
  return {
    from: vi.fn(() => ({
      where: vi.fn(() => Promise.resolve(result)),
    })),
  };
}

function limitedQuery(result: unknown[]) {
  return {
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        limit: vi.fn().mockResolvedValue(result),
      })),
    })),
  };
}

describe('runDisputeEscalationAutomation', () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    setSettingMock.mockResolvedValue(undefined);
    loadDisputeChainMock.mockResolvedValue([]);
    const actual = await vi.importActual<typeof import('@/lib/dispute-automation')>('@/lib/dispute-automation');
    buildEscalationPlanMock.mockImplementation(actual.buildEscalationPlan);
  });

  it('never selects disputes of archived clients as escalation candidates', async () => {
    const where = vi.fn((_condition: unknown) => Promise.resolve([]));
    dbMock.select.mockReturnValueOnce({ from: vi.fn(() => ({ where })) });
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const { runDisputeEscalationAutomation } = await import('@/lib/dispute-escalation-runner');
    await runDisputeEscalationAutomation({ dryRun: true });
    const rendered = new PgDialect().sqlToQuery(where.mock.calls[0][0] as never);
    expect(rendered.sql).toContain('"clients"."archived_at" is null');
  });

  it('refuses to escalate when the server policy decision is not approved', async () => {
    const candidate = {
      id: 'dispute-2',
      clientId: 'client-1',
      negativeItemId: 'item-1',
      bureau: 'experian',
      round: 1,
      status: 'sent',
      responseReceivedAt: null,
      escalationReadyAt: new Date('2026-08-01T00:00:00.000Z'),
      evidenceDocumentIds: null,
      outcome: null,
    };
    dbMock.select
      .mockReturnValueOnce(query([candidate]))
      .mockReturnValueOnce(limitedQuery([]))
      .mockReturnValueOnce(queryChain([{ id: 'item-1', creditAccountId: null, creditorName: 'Example Bank', originalCreditor: null, itemType: 'collection', amount: 100, dateReported: null }]))
      // loadEffectiveNegativeItemsWithAccounts: no linked account, no live corrections
      .mockReturnValueOnce(queryChain([]))
      // The item's evidence packets: none, so the high-risk plan has no client confirmation.
      .mockReturnValueOnce(query([]));
    buildEscalationPlanMock.mockReturnValue({
      nextRound: 2,
      targetRecipient: 'bureau',
      disputeType: 'method_of_verification',
      methodology: 'method_of_verification',
      reasonCodes: ['not_mine'],
      customReason: 'High-risk plan',
    });

    const { runDisputeEscalationAutomation } = await import('@/lib/dispute-escalation-runner');
    const { generateUniqueDisputeLetter } = await import('@/lib/ai-letter-generator');
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
    const result = await runDisputeEscalationAutomation({ dryRun: false });

    expect(result).toMatchObject({ checked: 1, escalated: 0, would_escalate: 0, skipped: 1 });
    expect(generateUniqueDisputeLetter).not.toHaveBeenCalled();
    expect(persistGeneratedDisputeDraft).not.toHaveBeenCalled();
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  it('never drafts the next round for an item staff marked not disputing, and records why', async () => {
    const candidate = {
      id: 'dispute-5', clientId: 'client-1', negativeItemId: 'item-1', bureau: 'experian', round: 1, status: 'sent',
      responseReceivedAt: null, escalationReadyAt: new Date('2026-08-01T00:00:00.000Z'), evidenceDocumentIds: null, outcome: null,
    };
    dbMock.select
      .mockReturnValueOnce(query([candidate]))
      .mockReturnValueOnce(limitedQuery([]))
      .mockReturnValueOnce(queryChain([{ id: 'item-1', creditAccountId: null, creditorName: 'Example Bank', originalCreditor: null, itemType: 'collection', amount: 100, dateReported: null, disposition: 'not_disputing' }]))
      .mockReturnValueOnce(queryChain([]));

    const { runDisputeEscalationAutomation } = await import('@/lib/dispute-escalation-runner');
    const { generateUniqueDisputeLetter } = await import('@/lib/ai-letter-generator');
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
    const result = await runDisputeEscalationAutomation({ dryRun: false });

    expect(result).toMatchObject({ checked: 1, escalated: 0, skipped: 1, skip_reasons: [{ dispute_id: 'dispute-5', reason: 'not_disputing' }] });
    expect(buildEscalationPlanMock).not.toHaveBeenCalled();
    expect(generateUniqueDisputeLetter).not.toHaveBeenCalled();
    expect(persistGeneratedDisputeDraft).not.toHaveBeenCalled();
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  it.each([true, false])('drafts nothing when the saved account number cannot be read, and lists it for staff (dry run: %s)', async (dryRun) => {
    const candidate = {
      id: 'dispute-6', clientId: 'client-1', negativeItemId: 'item-1', bureau: 'experian', round: 1, status: 'sent',
      responseReceivedAt: null, escalationReadyAt: new Date('2026-08-01T00:00:00.000Z'), evidenceDocumentIds: null, outcome: null,
    };
    dbMock.select
      .mockReturnValueOnce(query([candidate]))
      .mockReturnValueOnce(limitedQuery([]))
      .mockReturnValueOnce(queryChain([{ id: 'item-1', creditAccountId: 'acct-1', creditorName: 'Example Bank', originalCreditor: null, itemType: 'collection', amount: 100, dateReported: null, disposition: 'disputable' }]))
      .mockReturnValueOnce(queryChain([{ id: 'acct-1', creditorName: 'Example Bank', accountNumber: `v3:lost-key:${'0'.repeat(32)}:${'0'.repeat(32)}:${'ab'.repeat(8)}` }]))
      .mockReturnValueOnce(queryChain([]));

    const { runDisputeEscalationAutomation } = await import('@/lib/dispute-escalation-runner');
    const { generateUniqueDisputeLetter } = await import('@/lib/ai-letter-generator');
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
    const { manualFollowUpFrom } = await import('@/lib/escalation-follow-up');
    const result = await runDisputeEscalationAutomation({ dryRun });

    const reason = { dispute_id: 'dispute-6', reason: 'account_number_unreadable' };
    expect(result).toMatchObject({ success: true, checked: 1, escalated: 0, would_escalate: 0, skipped: 1, skip_reasons: [reason] });
    expect(manualFollowUpFrom({ dryRun: false, skipReasons: result.skip_reasons }).items).toEqual([reason]);
    expect(generateUniqueDisputeLetter).not.toHaveBeenCalled();
    expect(persistGeneratedDisputeDraft).not.toHaveBeenCalled();
  });

  it('skips a candidate whose client has no address and records why', async () => {
    const candidate = {
      id: 'dispute-4',
      clientId: 'client-1',
      negativeItemId: 'item-1',
      bureau: 'experian',
      round: 1,
      status: 'sent',
      responseReceivedAt: null,
      escalationReadyAt: new Date('2026-08-01T00:00:00.000Z'),
      evidenceDocumentIds: null,
      outcome: null,
    };
    dbMock.select
      .mockReturnValueOnce(query([candidate]))
      .mockReturnValueOnce(limitedQuery([]))
      .mockReturnValueOnce(queryChain([{ id: 'item-1', creditAccountId: null, creditorName: 'Example Bank', originalCreditor: null, itemType: 'collection', amount: 100, dateReported: null }]))
      // loadEffectiveNegativeItemsWithAccounts: no linked account, no live corrections
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(limitedQuery([{ firstName: 'Jane', lastName: 'Client', streetAddress: null, city: null, state: null, zipCode: null, dateOfBirth: null, ssnLast4: null }]));
    buildEscalationPlanMock.mockReturnValue({
      nextRound: 2,
      targetRecipient: 'bureau',
      disputeType: 'method_of_verification',
      methodology: 'method_of_verification',
      reasonCodes: ['verification_required'],
      customReason: 'No response',
    });

    const { runDisputeEscalationAutomation } = await import('@/lib/dispute-escalation-runner');
    const { generateUniqueDisputeLetter } = await import('@/lib/ai-letter-generator');
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
    const result = await runDisputeEscalationAutomation({ dryRun: false });

    expect(result).toMatchObject({
      checked: 1,
      escalated: 0,
      skipped: 1,
      skip_reasons: [{
        dispute_id: 'dispute-4',
        reason: 'letter_identity_incomplete',
        missing: ['streetAddress', 'city', 'state', 'zip'],
      }],
    });
    expect(generateUniqueDisputeLetter).not.toHaveBeenCalled();
    expect(persistGeneratedDisputeDraft).not.toHaveBeenCalled();
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(setSettingMock).toHaveBeenCalledWith(
      'automation.dispute_escalations.last_run',
      expect.objectContaining({ skipped: 1, skipReasons: result.skip_reasons }),
      expect.objectContaining({ category: 'compliance' }),
    );
  });

  it('defers an ineligible CFPB candidate and records its next eligibility date', async () => {
    const eligibleAt = new Date('2026-09-01T00:00:00.000Z');
    const candidate = {
      id: 'dispute-3',
      clientId: 'client-1',
      negativeItemId: 'item-1',
      bureau: 'experian',
      round: 3,
      status: 'sent',
      responseReceivedAt: null,
      escalationReadyAt: new Date('2026-08-01T00:00:00.000Z'),
      priorDisputeId: null,
      outcome: 'no_response',
    };

    dbMock.select
      .mockReturnValueOnce(query([candidate]))
      .mockReturnValueOnce(limitedQuery([]))
      .mockReturnValueOnce(queryChain([{ id: 'item-1', creditAccountId: null, creditorName: 'Example Bank', originalCreditor: null, itemType: 'collection', amount: 100, dateReported: null }]))
      // loadEffectiveNegativeItemsWithAccounts: no linked account, no live corrections
      .mockReturnValueOnce(queryChain([]));
    decideEscalationMock.mockReturnValue({
      kind: 'blocked',
      message: 'CFPB complaint is not yet eligible',
      eligibility: { eligible: false, reason: 'still_pending', eligibleAt },
    });

    const { runDisputeEscalationAutomation } = await import('@/lib/dispute-escalation-runner');
    const result = await runDisputeEscalationAutomation({ dryRun: false });

    expect(result).toMatchObject({
      checked: 1,
      escalated: 0,
      skipped: 0,
      deferred: 1,
      next_eligibility_at: eligibleAt.toISOString(),
    });
    expect(setSettingMock).toHaveBeenCalledWith(
      'automation.dispute_escalations.last_run',
      expect.objectContaining({ deferred: 1, nextEligibilityAt: eligibleAt.toISOString() }),
      expect.objectContaining({ category: 'compliance' }),
    );
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });
});

describe('buildEscalationLetterParams', () => {
  it('keeps the selected plan and bureau item data intact for generation', async () => {
    const { buildEscalationLetterParams } = await import('@/lib/dispute-escalation-runner');
    const result = buildEscalationLetterParams({
      consumer: { fullName: 'Jane Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zip: '12207' },
      dispute: { bureau: 'experian' },
      negativeItem: {
        id: 'item-1',
        creditorName: 'Example Bank',
        originalCreditor: 'Original Bank',
        itemType: 'collection',
        amount: 125,
        dateReported: new Date('2026-01-01T00:00:00.000Z'),
      },
      creditAccount: { accountNumber: '123456789' },
      plan: {
        nextRound: 3,
        targetRecipient: 'bureau',
        disputeType: 'new_evidence',
        methodology: 'factual',
        reasonCodes: ['previously_disputed', 'new_evidence'],
        customReason: 'Disputing again with new information',
      },
    });

    expect(result).toMatchObject({
      round: 3,
      targetRecipient: 'bureau',
      clientData: { fullName: 'Jane Client' },
      itemData: {
        creditorName: 'Example Bank',
        originalCreditor: 'Original Bank',
        accountNumber: '123456789',
        bureau: 'experian',
      },
      reasonCodes: ['previously_disputed', 'new_evidence'],
    });
  });
});
