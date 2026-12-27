import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const txMock = vi.hoisted(() => ({
  insert: vi.fn(() => ({ values: vi.fn().mockResolvedValue(undefined) })),
  update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })) })),
  select: vi.fn(),
}));

const dbMock = vi.hoisted(() => ({
  transaction: vi.fn(),
  select: vi.fn(),
}));

vi.mock('@/db/client', () => ({ db: dbMock }));

const APPROVED_DECISION = {
  approved: true,
  reasonCodes: ['verification_required'],
  requiredEvidence: ['identity_document', 'proof_of_address'],
  claimRisk: 'ordinary' as const,
  targetRecipient: 'bureau' as const,
  violations: [],
};

describe('persistGeneratedDisputeDraft', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof txMock) => Promise<unknown>) => callback(txMock));
  });

  it('keeps the confirmed claim files on a second bureau letter alongside selected enclosures', async () => {
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
    txMock.select.mockReturnValueOnce({ from: () => ({ where: async () => [{ documentIds: '["proof","shared"]' }] }) });
    await persistGeneratedDisputeDraft({
      clientId: 'client-1', bureau: 'equifax', disputeReason: 'verification_required', disputeType: 'standard',
      round: 1, reasonCodes: ['verification_required'], policyDecision: APPROVED_DECISION, generatedByAi: false,
      letterContent: 'Please investigate', items: [{ kind: 'tradeline' }], evidencePacketIds: ['claim'], enclosureIds: ['shared'],
    });
    expect(txMock.insert.mock.results[0].value.values.mock.calls[0][0].evidenceDocumentIds).toBe('["shared","proof"]');
  });

  it('stores the dunning notice date on the dispute', async () => {
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
    const dunningNoticeDate = new Date('2026-11-01T00:00:00.000Z');
    await persistGeneratedDisputeDraft({
      clientId: 'client-1', bureau: 'experian', disputeReason: 'verification_required', disputeType: 'standard',
      round: 1, reasonCodes: ['verification_required'], policyDecision: APPROVED_DECISION, generatedByAi: false,
      letterContent: 'Please validate this debt', items: [{ kind: 'tradeline' }], methodology: 'debt_validation', dunningNoticeDate,
    });
    expect(txMock.insert.mock.results[0].value.values.mock.calls[0][0].dunningNoticeDate).toEqual(dunningNoticeDate);
  });

  it('leaves the dunning notice date out of the values when none is given', async () => {
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
    await persistGeneratedDisputeDraft({
      clientId: 'client-1', bureau: 'experian', disputeReason: 'verification_required', disputeType: 'standard',
      round: 1, reasonCodes: ['verification_required'], policyDecision: APPROVED_DECISION, generatedByAi: false,
      letterContent: 'Please investigate', items: [{ kind: 'tradeline' }],
    });
    expect(txMock.insert.mock.results[0].value.values.mock.calls[0][0]).not.toHaveProperty('dunningNoticeDate');
  });

  it('masks item account numbers and persists the first letter revision atomically', async () => {
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');

    const result = await persistGeneratedDisputeDraft({
      clientId: 'client-1',
      bureau: 'experian',
      disputeReason: 'verification_required',
      disputeType: 'standard',
      round: 1,
      reasonCodes: ['verification_required'],
      policyDecision: APPROVED_DECISION,
      generatedByAi: true,
      letterContent: 'A compliant letter',
      accountNumber: '123456789',
      items: [{
        kind: 'tradeline',
        bureau: 'experian',
        creditorName: 'Example Bank',
        accountNumber: '123456789',
      }],
    });

    expect(result.revision).toBe(1);
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
    expect(txMock.insert).toHaveBeenCalledTimes(2);

    const { decryptSnapshotItem } = await import('@/lib/db-encryption');
    const disputeInsert = txMock.insert.mock.results[0]?.value;
    const disputeValues = disputeInsert.values.mock.calls[0]?.[0];
    expect(disputeValues.letterContextSnapshot).not.toContain('Example Bank');
    expect(disputeValues.letterContextSnapshot).not.toContain('123456789');
    const parsedSnapshot = JSON.parse(disputeValues.letterContextSnapshot);
    expect(parsedSnapshot).toMatchObject({
      version: 1,
      reasonCodes: ['verification_required'],
      identityTheftFlag: false,
    });
    expect(decryptSnapshotItem(parsedSnapshot.items[0])).toEqual({
      kind: 'tradeline',
      bureau: 'experian',
      creditorName: 'Example Bank',
      accountNumber: '****6789',
    });
    const { decrypt, isCiphertextValue } = await import('@/lib/encryption');
    expect(isCiphertextValue(disputeValues.accountNumber)).toBe(true);
    expect(decrypt(disputeValues.accountNumber)).toBe('****6789');

    const revisionInsert = txMock.insert.mock.results[1]?.value;
    expect(revisionInsert.values.mock.calls[0]?.[0]).toMatchObject({
      disputeId: result.disputeId,
      revision: 1,
      source: 'generated',
    });
  });

  it('does not expose full account values in generation metadata or snapshots', async () => {
    const { buildLetterContextSnapshot } = await import('@/lib/dispute-draft-generator');
    const { decryptSnapshotItem } = await import('@/lib/db-encryption');

    const snapshot = buildLetterContextSnapshot({
      reasonCodes: ['identity_theft'],
      items: [{ kind: 'tradeline', accountNumber: '999988887777' }],
    });

    expect(snapshot).not.toContain('999988887777');
    expect(snapshot).not.toContain('****7777');
    const parsed = JSON.parse(snapshot);
    expect(decryptSnapshotItem(parsed.items[0]).accountNumber).toBe('****7777');
  });

  it('regenerates a supplied draft ID by appending one revision instead of inserting a duplicate dispute', async () => {
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
    const existingDraftQuery = {
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn().mockResolvedValue([{ id: 'draft-1', status: 'draft' }]),
        })),
      })),
    };
    const latestRevisionQuery = {
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          orderBy: vi.fn(() => ({
            limit: vi.fn().mockResolvedValue([{ revision: 1 }]),
          })),
        })),
      })),
    };
    txMock.select
      .mockImplementationOnce(() => existingDraftQuery)
      .mockImplementationOnce(() => latestRevisionQuery);

    const result = await persistGeneratedDisputeDraft({
      draftId: 'draft-1',
      clientId: 'client-1',
      bureau: 'experian',
      disputeReason: 'verification_required',
      disputeType: 'standard',
      round: 1,
      reasonCodes: ['verification_required'],
      policyDecision: APPROVED_DECISION,
      generatedByAi: true,
      letterContent: 'A regenerated letter',
      items: [{ kind: 'tradeline', bureau: 'experian', creditorName: 'Example Bank' }],
    });

    expect(result).toEqual({ disputeId: 'draft-1', revision: 2, serviceEngagementId: null });
    expect(txMock.insert).toHaveBeenCalledTimes(1);
    expect(txMock.update).toHaveBeenCalledTimes(1);
    expect(txMock.insert.mock.results[0]?.value.values.mock.calls[0]?.[0]).toMatchObject({
      disputeId: 'draft-1',
      revision: 2,
      source: 'generated',
    });
  });

  it('refuses to persist a draft whose policy decision is not approved', async () => {
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');

    await expect(persistGeneratedDisputeDraft({
      clientId: 'client-1',
      bureau: 'experian',
      disputeReason: 'not_mine',
      disputeType: 'standard',
      round: 1,
      reasonCodes: ['not_mine'],
      policyDecision: { ...APPROVED_DECISION, approved: false, violations: ['High-risk claims require claim-specific evidence.'] },
      generatedByAi: false,
      letterContent: 'A letter',
      items: [{ kind: 'tradeline', bureau: 'experian' }],
    })).rejects.toThrow('An approved dispute policy decision is required');
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });
  it('stores the round list (dispute cycle) the letter was generated from', async () => {
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
    await persistGeneratedDisputeDraft({
      clientId: 'client-1', bureau: 'experian', disputeReason: 'verification_required', disputeType: 'standard', round: 2,
      reasonCodes: ['verification_required'], policyDecision: APPROVED_DECISION, generatedByAi: false, letterContent: 'A letter',
      items: [{ kind: 'tradeline', bureau: 'experian' }], disputeCycleId: 'cycle-1',
    });
    expect(txMock.insert.mock.results[0]?.value.values.mock.calls[0]?.[0]).toMatchObject({ disputeCycleId: 'cycle-1' });
  });

  it('leaves the cycle unset when the letter is not from a round list', async () => {
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
    await persistGeneratedDisputeDraft({
      clientId: 'client-1', bureau: 'experian', disputeReason: 'verification_required', disputeType: 'standard', round: 1,
      reasonCodes: ['verification_required'], policyDecision: APPROVED_DECISION, generatedByAi: false, letterContent: 'A letter',
      items: [{ kind: 'tradeline', bureau: 'experian' }],
    });
    expect(txMock.insert.mock.results[0]?.value.values.mock.calls[0]?.[0]).not.toHaveProperty('disputeCycleId');
  });

  const baseDraft = {
    clientId: 'client-1', bureau: 'experian', disputeReason: 'verification_required', disputeType: 'standard', round: 1,
    reasonCodes: ['verification_required'], policyDecision: APPROVED_DECISION, generatedByAi: false, letterContent: 'A letter',
    items: [{ kind: 'tradeline' as const, bureau: 'experian' }],
  };
  const activeList = (ids: string[]) => ({ from: () => ({ where: () => Promise.resolve(ids.map((id) => ({ id }))) }) });

  it("binds a draft created without an engagement to the client's sole active engagement", async () => {
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
    dbMock.select.mockImplementationOnce(() => activeList(['eng-1']));
    await persistGeneratedDisputeDraft(baseDraft);
    expect(txMock.insert.mock.results[0]?.value.values.mock.calls[0]?.[0]).toMatchObject({ serviceEngagementId: 'eng-1' });
  });

  it('leaves the draft unbound (and still creates it) with several or no active engagements', async () => {
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
    dbMock.select.mockImplementationOnce(() => activeList(['eng-1', 'eng-2']));
    await persistGeneratedDisputeDraft(baseDraft);
    expect(txMock.insert.mock.results[0]?.value.values.mock.calls[0]?.[0]).toMatchObject({ serviceEngagementId: null });
    dbMock.select.mockImplementationOnce(() => activeList([]));
    await persistGeneratedDisputeDraft(baseDraft);
    expect(txMock.insert.mock.results[2]?.value.values.mock.calls[0]?.[0]).toMatchObject({ serviceEngagementId: null });
  });

  it('keeps an explicit engagement without looking one up', async () => {
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
    await persistGeneratedDisputeDraft({ ...baseDraft, serviceEngagementId: 'eng-explicit' });
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(txMock.insert.mock.results[0]?.value.values.mock.calls[0]?.[0]).toMatchObject({ serviceEngagementId: 'eng-explicit' });
  });

  it('looks the default engagement up BEFORE the transaction and still creates the draft when the lookup throws (N5)', async () => {
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
    dbMock.select.mockImplementationOnce(() => { throw new Error('42P01 relation missing'); });
    await persistGeneratedDisputeDraft(baseDraft);
    expect(dbMock.select.mock.invocationCallOrder[0]).toBeLessThan(dbMock.transaction.mock.invocationCallOrder[0]);
    expect(txMock.select).not.toHaveBeenCalled();
    expect(txMock.insert.mock.results[0]?.value.values.mock.calls[0]?.[0]).toMatchObject({ serviceEngagementId: null });
  });

  describe('regenerating an existing draft (N3)', () => {
    const existingRow = (serviceEngagementId: string | null) => ({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([{ id: 'draft-1', status: 'draft', serviceEngagementId }]) }) }),
    });
    const lastRevision = () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: () => Promise.resolve([{ revision: 1 }]) }) }) }) });

    it('keeps the stored engagement when the input omits one, even if a different one is now the sole active', async () => {
      const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
      dbMock.select.mockImplementationOnce(() => activeList(['eng-new']));
      txMock.select.mockImplementationOnce(() => existingRow('eng-stored')).mockImplementationOnce(() => lastRevision());
      await persistGeneratedDisputeDraft({ ...baseDraft, draftId: 'draft-1' });
      expect(txMock.update.mock.results[0]?.value.set.mock.calls[0]?.[0]).toMatchObject({ serviceEngagementId: 'eng-stored' });
    });

    it('binds an unbound draft to the sole active restoration engagement, and never to null over a stored one', async () => {
      const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
      dbMock.select.mockImplementationOnce(() => activeList([]));
      txMock.select.mockImplementationOnce(() => existingRow('eng-stored')).mockImplementationOnce(() => lastRevision());
      await persistGeneratedDisputeDraft({ ...baseDraft, draftId: 'draft-1' });
      expect(txMock.update.mock.results[0]?.value.set.mock.calls[0]?.[0]).toMatchObject({ serviceEngagementId: 'eng-stored' });
      dbMock.select.mockImplementationOnce(() => activeList(['eng-9']));
      txMock.select.mockImplementationOnce(() => existingRow(null)).mockImplementationOnce(() => lastRevision());
      await persistGeneratedDisputeDraft({ ...baseDraft, draftId: 'draft-1' });
      expect(txMock.update.mock.results[1]?.value.set.mock.calls[0]?.[0]).toMatchObject({ serviceEngagementId: 'eng-9' });
    });

    it('lets an explicit engagement in the input replace the stored one', async () => {
      const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
      txMock.select.mockImplementationOnce(() => existingRow('eng-stored')).mockImplementationOnce(() => lastRevision());
      await persistGeneratedDisputeDraft({ ...baseDraft, draftId: 'draft-1', serviceEngagementId: 'eng-explicit' });
      expect(txMock.update.mock.results[0]?.value.set.mock.calls[0]?.[0]).toMatchObject({ serviceEngagementId: 'eng-explicit' });
    });
  });
  describe('lockEngagement (a dispute created already sent)', () => {
    const baseSent = {
      clientId: 'client-1',
      bureau: 'experian',
      disputeReason: 'verification_required',
      disputeType: 'standard',
      round: 1,
      reasonCodes: ['verification_required'],
      policyDecision: APPROVED_DECISION,
      generatedByAi: true,
      letterContent: 'A compliant letter',
      items: [{ kind: 'tradeline' as const, bureau: 'experian', creditorName: 'Example Bank' }],
      serviceEngagementId: 'eng-1',
      status: 'sent',
    };
    const lockRow = (row: unknown) => ({ from: () => ({ where: () => ({ limit: () => ({ for: () => Promise.resolve(row ? [row] : []) }) }) }) });

    it('locks the engagement FOR SHARE as the first statement, before the dispute insert', async () => {
      const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
      const order: string[] = [];
      txMock.select.mockImplementationOnce(() => { order.push('lock'); return lockRow({ status: 'active', clientId: 'client-1', serviceType: 'credit_restoration' }); });
      txMock.insert.mockImplementation(() => { order.push('insert'); return { values: vi.fn().mockResolvedValue(undefined) }; });
      const result = await persistGeneratedDisputeDraft({ ...baseSent, lockEngagement: { engagementId: 'eng-1', clientId: 'client-1' } });
      expect(result.revision).toBe(1);
      expect(order[0]).toBe('lock');
      expect(order.slice(1)).toEqual(['insert', 'insert']);
    });

    it('refuses with a typed 409 error and inserts nothing when a cancellation committed between the check and the write', async () => {
      const { persistGeneratedDisputeDraft, DisputeEngagementRefusedError } = await import('@/lib/dispute-draft-generator');
      txMock.select.mockImplementationOnce(() => lockRow({ status: 'closed', clientId: 'client-1', serviceType: 'credit_restoration' }));
      const error = await persistGeneratedDisputeDraft({ ...baseSent, lockEngagement: { engagementId: 'eng-1', clientId: 'client-1' } }).catch((e) => e);
      expect(error).toBeInstanceOf(DisputeEngagementRefusedError);
      expect(error.response.status).toBe(409);
      expect(await error.response.json()).toMatchObject({ code: 'ENGAGEMENT_NOT_ACTIVE' });
      expect(txMock.insert).not.toHaveBeenCalled();
    });

    it('takes no engagement lock when lockEngagement is not given', async () => {
      const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
      txMock.insert.mockImplementation(() => ({ values: vi.fn().mockResolvedValue(undefined) }));
      await persistGeneratedDisputeDraft({ ...baseSent, status: 'draft' });
      expect(txMock.select).not.toHaveBeenCalled();
    });
  });
});

describe('disputes.creditor_name at rest', () => {
  const previousKey = process.env.ENCRYPTION_KEY;
  beforeAll(() => { process.env.ENCRYPTION_KEY = 'ab'.repeat(32); });
  afterAll(() => {
    if (previousKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = previousKey;
  });
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof txMock) => Promise<unknown>) => callback(txMock));
    txMock.insert.mockImplementation(() => ({ values: vi.fn().mockResolvedValue(undefined) }));
  });

  it.each(['plaintext', 'already encrypted'])('is written encrypted once when the input is %s', async (shape) => {
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
    const { encrypt, decrypt } = await import('@/lib/encryption');
    await persistGeneratedDisputeDraft({
      clientId: 'client-1', bureau: 'experian', disputeReason: 'verification_required', disputeType: 'standard',
      round: 1, reasonCodes: ['verification_required'], policyDecision: APPROVED_DECISION, generatedByAi: false,
      letterContent: 'Please investigate', items: [{ kind: 'tradeline' }],
      creditorName: shape === 'plaintext' ? 'Acme Bank' : encrypt('Acme Bank'),
    });
    const stored = txMock.insert.mock.results[0].value.values.mock.calls[0][0].creditorName;
    expect(stored).not.toContain('Acme');
    expect(decrypt(stored)).toBe('Acme Bank');
  });
});
