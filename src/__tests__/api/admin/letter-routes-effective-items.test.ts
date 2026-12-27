import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { clients, creditAccounts, itemCorrections, negativeItems, personalInfoDisputes, serviceEngagements } from '@/db/schema';

// The database answers by table, so these tests do not depend on each route's query order.
const rowsByTable = vi.hoisted(() => new Map<unknown, unknown[]>());
const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn() }));
const generateUniqueDisputeLetterMock = vi.hoisted(() => vi.fn());
const generateMultiItemDisputeLetterMock = vi.hoisted(() => vi.fn());
const persistGeneratedDisputeDraftMock = vi.hoisted(() => vi.fn());
const recordSensitiveReadMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'admin-1', email: 'admin@example.com', role: 'super_admin' })) }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: recordSensitiveReadMock }));
vi.mock('@/lib/rate-limit-middleware', () => ({ rateLimited: () => (handler: unknown) => handler }));
vi.mock('@/lib/rate-limit', () => ({ sensitiveLimiter: {} }));
vi.mock('@/lib/db-encryption', async (importOriginal) => {
  const same = (data: unknown) => data;
  return {
    ...(await importOriginal<typeof import('@/lib/db-encryption')>()),
    DECRYPTION_FAILED: '[decryption-failed]',
    readableDecryptedValue: (value: string | null | undefined) => (typeof value === 'string' && value.trim() && value.trim() !== '[decryption-failed]' ? value : null),
    decryptNegativeItemData: same,
    decryptCreditAccountData: same,
    decryptClientData: same,
    decryptDisputeData: same,
    decryptPersonalInfoDisputeData: same,
  };
});
vi.mock('@/lib/letter-findings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-findings')>()),
  loadLetterFindings: async () => [],
}));
vi.mock('@/lib/high-risk-claim-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/high-risk-claim-gate')>()),
  decideHighRiskClaims: vi.fn(async () => ({
    kind: 'approved',
    policyDecision: { approved: true, reasonCodes: ['verification_required'], requiredEvidence: [], claimRisk: 'ordinary', targetRecipient: 'bureau', violations: [] },
    evidencePacketIds: [],
  })),
}));
vi.mock('@/lib/parser-review-gate', () => ({ requireLatestApprovedReportForClient: vi.fn(async () => ({ allowed: true })) }));
vi.mock('@/lib/letter-consumer-identity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-consumer-identity')>()),
  tryLoadLetterConsumerIdentity: vi.fn(async () => ({ ok: true, identity: { fullName: 'Jane Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zip: '12207' } })),
}));
vi.mock('@/lib/letter-generation-library', () => ({ selectLibraryForGeneration: vi.fn(async () => ({ chosen: null, score: 0, rationale: [], runnersUp: [] })) }));
// Only letter generation is faked; the analysis of the items is the real one.
vi.mock('@/lib/ai-letter-generator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai-letter-generator')>()),
  generateUniqueDisputeLetter: generateUniqueDisputeLetterMock,
  generateMultiItemDisputeLetter: generateMultiItemDisputeLetterMock,
}));
vi.mock('@/lib/dispute-draft-generator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dispute-draft-generator')>()),
  persistGeneratedDisputeDraft: persistGeneratedDisputeDraftMock,
}));

const item = (o: Record<string, unknown> = {}) => ({
  id: 'item-1', clientId: 'client-1', creditReportId: 'r1', creditAccountId: null, creditorName: 'MIDLND', originalCreditor: null,
  itemType: 'collection', amount: 1200, dateReported: null, riskSeverity: 'medium', disposition: 'disputable', ...o,
});
const correction = {
  id: 'k1', targetKind: 'negative_item', targetId: 'item-1', field: 'creditor_name', originalValue: 'MIDLND', correctedValue: 'Midland Funding',
  reason: 'Parser misread', createdById: 'u1', createdAt: new Date('2026-12-01T00:00:00Z'), supersededAt: null,
};

function arrange(itemRow: Record<string, unknown>) {
  rowsByTable.clear();
  rowsByTable.set(clients, [{ id: 'client-1', userId: null, firstName: 'Jane', lastName: 'Client' }]);
  rowsByTable.set(negativeItems, [itemRow]);
  rowsByTable.set(itemCorrections, [correction]);
}

const post = (url: string, body: Record<string, unknown>) => new NextRequest(url, { method: 'POST', body: JSON.stringify(body) });
const letterItemData = () => generateUniqueDisputeLetterMock.mock.calls[0][0].itemData;

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.select.mockImplementation(() => ({ from: (table: unknown) => queryChain(rowsByTable.get(table) ?? []) }));
  dbMock.update.mockImplementation(() => queryChain(undefined));
  dbMock.insert.mockImplementation(() => queryChain(undefined));
  generateUniqueDisputeLetterMock.mockResolvedValue({ letter: 'Generated letter', source: 'ai' });
  generateMultiItemDisputeLetterMock.mockResolvedValue({ letter: 'Generated letter', source: 'ai' });
  persistGeneratedDisputeDraftMock.mockResolvedValue({ disputeId: 'dispute-9', revision: 1 });
});

describe('POST /api/workspace/disputes/generate-letter', () => {
  const url = 'http://localhost/api/workspace/disputes/generate-letter';

  it('writes the letter from the staff-corrected creditor name', async () => {
    arrange(item());
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    await POST(post(url, { clientId: 'client-1', bureau: 'experian', negativeItemId: 'item-1', reasonCodes: ['verification_required'] }));
    expect(letterItemData()).toMatchObject({ creditorName: 'Midland Funding' });
  });

  const personalRow = (o: Record<string, unknown> = {}) => ({ id: 'pi-1', clientId: 'client-1', type: 'address', value: '742 Evergreen Terrace', bureau: 'experian', ...o });

  it('reads a personal-information item from the stored row, as its own disputedValue and never an account number', async () => {
    arrange(item());
    rowsByTable.set(personalInfoDisputes, [personalRow()]);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    const response = await POST(post(url, {
      clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'],
      disputeItems: [{ id: 'pi-1', kind: 'personal_info', value: 'Tampered by the request', itemType: 'personal_info_address' }],
    }));
    expect(response.status).toBe(200);
    const data = letterItemData();
    expect(data).toMatchObject({ creditorName: 'Personal Information', disputedValue: '742 Evergreen Terrace' });
    expect(data.accountNumber).toBeUndefined();
    const persisted = persistGeneratedDisputeDraftMock.mock.calls[0][0];
    expect(persisted.itemKind).toBe('personal_info');
    expect(persisted.accountNumber).toBeFalsy();
    expect(persisted.items[0].accountNumber).toBeUndefined();
    expect(persisted.items[0].kind).toBe('personal_info');
    expect(recordSensitiveReadMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'client_record', clientId: 'client-1', actorUserId: 'admin-1' }));
  });

  it('refuses a personal-information item whose stored value cannot be decrypted, with 422 and no letter', async () => {
    arrange(item());
    rowsByTable.set(personalInfoDisputes, [personalRow({ value: '[decryption-failed]' })]);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    const single = await POST(post(url, {
      clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'],
      disputeItems: [{ id: 'pi-1', kind: 'personal_info' }],
    }));
    const combined = await POST(post(url, {
      clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'], combineItems: true,
      disputeItems: [{ id: 'pi-1', kind: 'personal_info' }],
    }));
    for (const response of [single, combined]) {
      expect(response.status).toBe(422);
      await expect(response.json()).resolves.toMatchObject({ code: 'PERSONAL_INFO_UNREADABLE' });
    }
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
    expect(generateMultiItemDisputeLetterMock).not.toHaveBeenCalled();
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
  });

  it('writes the letter from the staff-corrected creditor name, not the name the wizard sent for a stored tradeline', async () => {
    arrange(item());
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    await POST(post(url, {
      clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'],
      disputeItems: [{ id: 'item-1', kind: 'tradeline', creditorName: 'MIDLND', itemType: 'collection' }],
    }));
    expect(letterItemData()).toMatchObject({ creditorName: 'Midland Funding' });
    await POST(post(url, {
      clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'], combineItems: true,
      disputeItems: [{ id: 'item-1', kind: 'tradeline', creditorName: 'MIDLND', itemType: 'collection' }],
    }));
    expect(generateMultiItemDisputeLetterMock.mock.calls[0][0].items[0]).toMatchObject({ creditorName: 'Midland Funding' });
  });

  it('answers 404 for a personal-information id that is missing or another client\'s, instead of using the request data', async () => {
    arrange(item());
    rowsByTable.set(personalInfoDisputes, [personalRow({ clientId: 'client-2' })]);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    for (const kind of ['personal_info', 'personal']) {
      const response = await POST(post(url, {
        clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'],
        disputeItems: [{ id: 'pi-1', kind, value: 'Whatever the request says' }],
      }));
      expect(response.status).toBe(404);
    }
    rowsByTable.set(personalInfoDisputes, []);
    const missing = await POST(post(url, {
      clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'], combineItems: true,
      disputeItems: [{ id: 'nope', kind: 'personal_info', value: 'x' }],
    }));
    expect(missing.status).toBe(404);
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
  });

  it('loads the personal value from the database on the combined path too', async () => {
    arrange(item());
    rowsByTable.set(personalInfoDisputes, [personalRow()]);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    const response = await POST(post(url, {
      clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'], combineItems: true,
      disputeItems: [{ id: 'pi-1', kind: 'personal', value: 'Tampered by the request' }],
    }));
    expect(response.status).toBe(200);
    expect(generateMultiItemDisputeLetterMock.mock.calls[0][0].items[0]).toMatchObject({ disputedValue: '742 Evergreen Terrace' });
    expect(generateMultiItemDisputeLetterMock.mock.calls[0][0].items[0].accountNumber).toBeUndefined();
  });

  it('refuses an item staff marked not disputing', async () => {
    arrange(item({ disposition: 'not_disputing' }));
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    const response = await POST(post(url, { clientId: 'client-1', bureau: 'experian', negativeItemId: 'item-1', reasonCodes: ['verification_required'] }));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'NOT_DISPUTABLE' });
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
  });

  it('refuses a wizard disputeItems entry that resolves to a not-disputing item, before generating or persisting', async () => {
    arrange(item({ disposition: 'not_disputing' }));
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    const response = await POST(post(url, {
      clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'],
      disputeItems: [{ id: 'item-1', kind: 'tradeline', creditorName: 'Whatever the UI sent', itemType: 'collection' }],
    }));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'NOT_DISPUTABLE' });
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
  });

  it('refuses a combined wizard letter when any entry names a not-disputing item through negativeItemId', async () => {
    arrange(item({ disposition: 'not_disputing' }));
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    const response = await POST(post(url, {
      clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'], combineItems: true,
      disputeItems: [{ id: 'row-7', kind: 'tradeline', negativeItemId: 'item-1', creditorName: 'A' }, { id: 'free-1', kind: 'personal', value: 'Old address' }],
    }));
    expect(response.status).toBe(409);
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
  });

  it('still generates and persists for a disputable wizard item', async () => {
    arrange(item());
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    const response = await POST(post(url, {
      clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'],
      disputeItems: [{ id: 'item-1', kind: 'tradeline', creditorName: 'Midland Funding', itemType: 'collection' }],
    }));
    expect(response.status).toBe(200);
    expect(generateUniqueDisputeLetterMock).toHaveBeenCalledTimes(1);
    expect(persistGeneratedDisputeDraftMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a combined letter that includes a not-disputing item', async () => {
    arrange(item({ disposition: 'not_disputing' }));
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    const response = await POST(post(url, { clientId: 'client-1', bureau: 'experian', combineItems: true, negativeItemIds: ['item-1'], reasonCodes: ['verification_required'] }));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'NOT_DISPUTABLE' });
  });

  describe('client scoping of the named negative items', () => {
    const single = { clientId: 'client-1', bureau: 'experian', negativeItemId: 'item-1', reasonCodes: ['verification_required'] };
    const combined = { clientId: 'client-1', bureau: 'experian', combineItems: true, negativeItemIds: ['item-1'], reasonCodes: ['verification_required'] };

    it.each([
      ['single item', single],
      ['combined letter', combined],
    ])('refuses another client\'s item as not found (%s), before generating or persisting', async (_label, request) => {
      arrange(item({ clientId: 'client-2' }));
      const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
      const response = await POST(post(url, request));
      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toEqual({ error: 'Negative item not found', code: 'NOT_FOUND' });
      expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
      expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
    });

    it.each([
      ['wizard disputeItems tradeline', { clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'], disputeItems: [{ id: 'item-1', kind: 'tradeline', creditorName: 'Whatever the UI sent', itemType: 'collection' }] }],
      ['top-level negativeItemId beside disputeItems', { clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'], negativeItemId: 'item-1', disputeItems: [{ id: 'free-form', kind: 'inquiry' }] }],
    ])('refuses a foreign client item named through %s, before generating or persisting', async (_label, request) => {
      arrange(item({ clientId: 'client-2' }));
      const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
      const response = await POST(post(url, request));
      expect(response.status).toBe(404);
      expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
      expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
    });

    it.each([
      ['single item', { ...single, negativeItemId: 'missing' }],
      ['combined letter', { ...combined, negativeItemIds: ['item-1', 'missing'] }],
    ])('refuses an id that is not found (%s) instead of dropping it', async (_label, request) => {
      arrange(item());
      const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
      const response = await POST(post(url, request));
      expect(response.status).toBe(404);
      expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
    });
  });
});

describe('POST /api/workspace/disputes', () => {
  const url = 'http://localhost/api/workspace/disputes';
  const body = { clientId: 'client-1', bureau: 'experian', negativeItemId: 'item-1', disputeReason: 'verification_required', reasonCodes: ['verification_required'] };

  it('writes the letter and the dispute snapshot from the staff-corrected creditor name', async () => {
    arrange(item());
    const { POST } = await import('@/app/api/workspace/disputes/route');
    await POST(post(url, body));
    expect(letterItemData()).toMatchObject({ creditorName: 'Midland Funding' });
    expect(persistGeneratedDisputeDraftMock).toHaveBeenCalledWith(expect.objectContaining({
      creditorName: 'Midland Funding',
      items: [expect.objectContaining({ creditorName: 'Midland Funding' })],
    }));
  });

  it('refuses a new draft for an item staff marked not disputing', async () => {
    arrange(item({ disposition: 'not_disputing' }));
    const { POST } = await import('@/app/api/workspace/disputes/route');
    const response = await POST(post(url, body));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'NOT_DISPUTABLE' });
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
  });

  it.each([
    ['another client\'s item', { clientId: 'client-2' }],
    ['an unknown item', { id: 'other-item' }],
  ])('refuses %s as not found, before generating or persisting', async (_label, override) => {
    arrange(item(override));
    const { POST } = await import('@/app/api/workspace/disputes/route');
    const response = await POST(post(url, body));
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'Negative item not found', code: 'NOT_FOUND' });
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
  });
});

describe('account numbers on letters', () => {
  const generateUrl = 'http://localhost/api/workspace/disputes/generate-letter';
  const disputesUrl = 'http://localhost/api/workspace/disputes';
  const account = { id: 'acct-1', creditorName: 'MIDLND', accountNumber: '4417123456781234' };
  const accountCorrection = {
    id: 'k2', targetKind: 'credit_account', targetId: 'acct-1', field: 'account_number', originalValue: '4417123456781234', correctedValue: '9999888877776543',
    reason: 'Digits transposed', createdById: 'u1', createdAt: new Date('2026-12-01T00:00:00Z'), supersededAt: null,
  };

  /** An envelope sealed with a key this environment does not have. */
  const UNREADABLE = `v3:lost-key:${'0'.repeat(32)}:${'0'.repeat(32)}:${'ab'.repeat(8)}`;

  function arrangeLinked(corrections: unknown[] = []) {
    arrange(item({ creditAccountId: 'acct-1' }));
    rowsByTable.set(creditAccounts, [account]);
    rowsByTable.set(itemCorrections, corrections);
  }
  const generateBody = { clientId: 'client-1', bureau: 'experian', negativeItemId: 'item-1', reasonCodes: ['verification_required'] };
  const createBody = { clientId: 'client-1', bureau: 'experian', negativeItemId: 'item-1', disputeReason: 'verification_required', reasonCodes: ['verification_required'] };

  it('states the linked credit account number on a generated letter, not the tail of the item id', async () => {
    arrangeLinked();
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    await POST(post(generateUrl, generateBody));
    expect(letterItemData().accountNumber).toBe('4417123456781234');
    expect(persistGeneratedDisputeDraftMock).toHaveBeenCalledWith(expect.objectContaining({ accountNumber: '4417123456781234' }));
  });

  it('states the staff-corrected account number (Effective Value) on a generated letter', async () => {
    arrangeLinked([accountCorrection]);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    await POST(post(generateUrl, generateBody));
    expect(letterItemData().accountNumber).toBe('9999888877776543');
    expect(persistGeneratedDisputeDraftMock).toHaveBeenCalledWith(expect.objectContaining({ accountNumber: '9999888877776543' }));
  });

  it('overrides an account number the wizard sent for a stored tradeline with the Effective Value', async () => {
    arrangeLinked([accountCorrection]);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    await POST(post(generateUrl, {
      clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'],
      disputeItems: [{ id: 'item-1', kind: 'tradeline', creditorName: 'Midland Funding', itemType: 'collection', accountNumber: 'em-1' }],
    }));
    expect(letterItemData().accountNumber).toBe('9999888877776543');
  });

  it('states no account number for an item with no linked credit account (never the item id tail)', async () => {
    arrange(item());
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    await POST(post(generateUrl, generateBody));
    expect(letterItemData().accountNumber).toBeUndefined();
    const persisted = persistGeneratedDisputeDraftMock.mock.calls[0][0];
    expect(persisted.accountNumber).toBeFalsy();
    expect(persisted.items[0].accountNumber).toBeFalsy();
  });

  it('POST /disputes writes the corrected account number on the letter and the snapshot', async () => {
    arrangeLinked([accountCorrection]);
    const { POST } = await import('@/app/api/workspace/disputes/route');
    await POST(post(disputesUrl, createBody));
    expect(letterItemData().accountNumber).toBe('9999888877776543');
    expect(persistGeneratedDisputeDraftMock).toHaveBeenCalledWith(expect.objectContaining({
      accountNumber: '9999888877776543',
      items: [expect.objectContaining({ accountNumber: '9999888877776543' })],
    }));
  });

  const manualBody = { ...createBody, letterContent: 'To whom it may concern,\n\nPlease verify the MIDLND account.\n\nSincerely,\nJane Client' };
  it.each([
    ['generate-letter, one item', () => import('@/app/api/workspace/disputes/generate-letter/route'), generateUrl, generateBody],
    ['generate-letter, combined', () => import('@/app/api/workspace/disputes/generate-letter/route'), generateUrl, { ...generateBody, combineItems: true, negativeItemIds: ['item-1'] }],
    ['generate-letter, wizard item', () => import('@/app/api/workspace/disputes/generate-letter/route'), generateUrl, { clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'], disputeItems: [{ id: 'item-1', kind: 'tradeline', creditorName: 'MIDLND', itemType: 'collection', accountNumber: '4417123456781234' }] }],
    ['POST /disputes, generated', () => import('@/app/api/workspace/disputes/route'), disputesUrl, createBody],
    ['POST /disputes, supplied letter', () => import('@/app/api/workspace/disputes/route'), disputesUrl, manualBody],
  ])('refuses a letter whose saved account number cannot be read instead of leaving the number out (%s)', async (_label, load, target, request) => {
    arrangeLinked();
    rowsByTable.set(creditAccounts, [{ ...account, accountNumber: UNREADABLE }]);
    const { POST } = await load();
    const response = await POST(post(target, request));
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(422);
    expect(body.code).toBe('ACCOUNT_NUMBER_UNREADABLE');
    expect(JSON.stringify(body)).not.toContain(UNREADABLE);
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
    expect(generateMultiItemDisputeLetterMock).not.toHaveBeenCalled();
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
  });

  it('writes the letter when a live correction replaces the unreadable number', async () => {
    arrangeLinked([accountCorrection]);
    rowsByTable.set(creditAccounts, [{ ...account, accountNumber: UNREADABLE }]);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    expect((await POST(post(generateUrl, generateBody))).status).toBe(200);
    expect(letterItemData().accountNumber).toBe('9999888877776543');
  });

  it('hands the engagement named in the request to the persisted draft (service_engagement_id handoff)', async () => {
    arrangeLinked();
    rowsByTable.set(serviceEngagements, [{ id: 'eng-1', clientId: 'client-1', serviceType: 'credit_restoration', status: 'active' }]);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    await POST(post(generateUrl, { ...generateBody, serviceEngagementId: 'eng-1' }));
    expect(persistGeneratedDisputeDraftMock).toHaveBeenCalledWith(expect.objectContaining({ serviceEngagementId: 'eng-1' }));
  });
});

describe('findings on a combined bureau letter', () => {
  const generateUrl = 'http://localhost/api/workspace/disputes/generate-letter';
  const collection = (id: string, o: Record<string, unknown> = {}) => item({
    id, bureau: 'experian', itemType: 'collection', creditorName: `Creditor ${id}`, originalCreditor: null, amount: 90000, ...o,
  });
  const combined = (ids: string[], extra: Record<string, unknown> = {}) => post(generateUrl, {
    clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'], combineItems: true,
    metro2Violations: ['Violation text the client sent'],
    reasonCodesByItem: Object.fromEntries(ids.map((id) => [id, ['verification_required']])),
    disputeItems: ids.map((id) => ({ id, kind: 'tradeline', creditorName: 'Typed by the wizard', itemType: 'collection' })),
    ...extra,
  });
  const arrangeItems = (rows: Array<Record<string, unknown>>, corrections: unknown[] = []) => {
    rowsByTable.clear();
    rowsByTable.set(clients, [{ id: 'client-1', userId: null, firstName: 'Jane', lastName: 'Client', state: 'NY' }]);
    rowsByTable.set(negativeItems, rows);
    rowsByTable.set(itemCorrections, corrections);
  };
  const cited = () => generateMultiItemDisputeLetterMock.mock.calls[0][0].metro2Violations as string[] | undefined;

  it('cites only findings for items on that bureau, decided by the server and not taken from the request', async () => {
    arrangeItems([
      collection('i-ex', { creditorName: 'Midland Credit' }),
      collection('i-tu', { bureau: 'transunion', creditorName: 'Zeta Recovery Services' }),
    ]);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    await POST(combined(['i-ex', 'i-tu']));

    const text = (cited() ?? []).join('\n');
    expect(text).toContain('Midland Credit');
    expect(text).not.toContain('Zeta Recovery');
    expect(text).not.toContain('Violation text the client sent');
  });

  it('includes a legacy item stored with bureau combined in every bureau letter', async () => {
    arrangeItems([collection('i-legacy', { bureau: 'combined', creditorName: 'Midland Credit' })]);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    await POST(combined(['i-legacy']));

    expect((cited() ?? []).join('\n')).toContain('Midland Credit');
  });

  it('writes findings from the corrected Effective Values, not the raw item or the wizard entry', async () => {
    arrangeItems([collection('item-1', { creditorName: 'MIDLND' })], [correction]);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    await POST(combined(['item-1']));

    const text = (cited() ?? []).join('\n');
    expect(text).toContain('Midland Funding');
    expect(text).not.toContain('MIDLND');
    expect(text).not.toContain('Typed by the wizard');
  });

  describe('Medical Debt State Rules', () => {
    const medical = () => collection('i-med', { creditorName: 'City Hospital Billing', originalCreditor: 'City Hospital', amount: 32500 });
    const stateFinding = /New York General Business Law/;

    it('leaves out the NY statutory finding while counsel has not reviewed the rule, and keeps the bureau-policy finding', async () => {
      arrangeItems([medical()]);
      const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

      await POST(combined(['i-med']));

      const text = (cited() ?? []).join('\n');
      expect(text).not.toMatch(stateFinding);
      expect(text).toMatch(/medical debt policy/i);
    });

    it('asserts the NY statutory finding once the rule is marked counsel-reviewed', async () => {
      arrangeItems([medical()]);
      const { MEDICAL_DEBT_STATE_RULES } = await import('@/lib/medical-dispute-rules');
      MEDICAL_DEBT_STATE_RULES.ny.counselReviewed = true;
      try {
        const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
        await POST(combined(['i-med']));
        expect((cited() ?? []).join('\n')).toMatch(stateFinding);
      } finally {
        MEDICAL_DEBT_STATE_RULES.ny.counselReviewed = false;
      }
    });
  });
});
