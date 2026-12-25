import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { clients, disputes, inquiryDisputes, personalInfoDisputes } from '@/db/schema';

// The database answers by table, so these tests do not depend on each route's query order.
const decryptDisputeMock = vi.hoisted(() => vi.fn((data: unknown) => data));
const rowsByTable = vi.hoisted(() => new Map<unknown, unknown[]>());
const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn() }));
const findCreditorAddressMock = vi.hoisted(() => vi.fn());
const generateUniqueDisputeLetterMock = vi.hoisted(() => vi.fn());
const generateMultiItemDisputeLetterMock = vi.hoisted(() => vi.fn());
const persistMock = vi.hoisted(() => vi.fn());
const recordSensitiveReadMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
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
    decryptDisputeData: decryptDisputeMock,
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
    policyDecision: { approved: true, reasonCodes: ['verification_required'], requiredEvidence: [], claimRisk: 'ordinary', targetRecipient: 'collector', violations: [] },
    evidencePacketIds: [],
  })),
}));
vi.mock('@/lib/parser-review-gate', () => ({ requireLatestApprovedReportForClient: vi.fn(async () => ({ allowed: true })) }));
vi.mock('@/lib/letter-consumer-identity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-consumer-identity')>()),
  tryLoadLetterConsumerIdentity: vi.fn(async () => ({ ok: true, identity: { fullName: 'Jane Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zip: '12207' } })),
}));
vi.mock('@/lib/letter-generation-library', () => ({ selectLibraryForGeneration: vi.fn(async () => ({ chosen: null, score: 0, rationale: [], runnersUp: [] })) }));
vi.mock('@/lib/ai-letter-generator', () => ({
  DISPUTE_REASON_CODES: [],
  generateUniqueDisputeLetter: generateUniqueDisputeLetterMock,
  generateMultiItemDisputeLetter: generateMultiItemDisputeLetterMock,
}));
vi.mock('@/lib/dispute-draft-generator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dispute-draft-generator')>()),
  persistGeneratedDisputeDraft: persistMock,
}));
// Only the address-book lookup is faked: name normalisation and the resolution rules are the real ones.
vi.mock('@/lib/creditor-address-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/creditor-address-store')>()),
  findCreditorAddress: findCreditorAddressMock,
}));

const BOOK: Record<string, { normalizedName: string; entityType: string; street: string; city: string; state: string; zip: string }> = {
  'alpha collections': { normalizedName: 'alpha collections', entityType: 'collector', street: '1 Alpha Way', city: 'Buffalo', state: 'NY', zip: '14201' },
  'beta recovery': { normalizedName: 'beta recovery', entityType: 'collector', street: '2 Beta Road', city: 'Dallas', state: 'TX', zip: '75201' },
};
const ALPHA = BOOK['alpha collections'];

const url = 'http://localhost/api/workspace/disputes/generate-letter';
const entry = (id: string, creditorName: string) => ({ id, kind: 'inquiry', creditorName, itemType: 'collection' });
const post = (target: string, body: Record<string, unknown>) => new NextRequest(target, { method: 'POST', body: JSON.stringify(body) });
const BASE = {
  clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'], targetRecipient: 'collector', methodology: 'debt_validation',
};
const addressOf = (mock: ReturnType<typeof vi.fn>, call = 0) => mock.mock.calls[call][0].recipientAddress;

beforeEach(() => {
  vi.clearAllMocks();
  rowsByTable.clear();
  rowsByTable.set(clients, [{ id: 'client-1', userId: null, firstName: 'Jane', lastName: 'Client' }]);
  dbMock.select.mockImplementation(() => ({ from: (table: unknown) => queryChain(rowsByTable.get(table) ?? []) }));
  dbMock.update.mockImplementation(() => queryChain(undefined));
  dbMock.insert.mockImplementation(() => queryChain(undefined));
  findCreditorAddressMock.mockImplementation(async (name: string) => BOOK[name.trim().toLowerCase()] ?? null);
  persistMock.mockResolvedValue({ disputeId: 'dispute-9', revision: 1, serviceEngagementId: null });
  generateUniqueDisputeLetterMock.mockResolvedValue({ letter: 'Letter', source: 'ai' });
  generateMultiItemDisputeLetterMock.mockResolvedValue({ letter: 'Letter', source: 'ai' });
});

describe('POST /api/workspace/disputes/generate-letter: recipient address per creditor', () => {
  it('sends each creditor its own address when the wizard makes one request per creditor', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    await POST(post(url, { ...BASE, disputeItems: [entry('i-a', 'Alpha Collections')] }));
    await POST(post(url, { ...BASE, disputeItems: [entry('i-b', 'Beta Recovery')] }));

    expect(addressOf(generateUniqueDisputeLetterMock, 0)).toMatchObject({ street: '1 Alpha Way' });
    expect(addressOf(generateUniqueDisputeLetterMock, 1)).toMatchObject({ street: '2 Beta Road' });
  });

  it('replaces a request address that names a different creditor with the address on file', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    const response = await POST(post(url, { ...BASE, disputeItems: [entry('i-b', 'Beta Recovery')], recipientAddress: ALPHA }));

    expect(response.status).toBe(200);
    expect(addressOf(generateUniqueDisputeLetterMock)).toMatchObject({ street: '2 Beta Road' });
  });

  it('refuses when the request address is for another creditor and none is on file', async () => {
    findCreditorAddressMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    const response = await POST(post(url, { ...BASE, disputeItems: [entry('i-b', 'Beta Recovery')], recipientAddress: ALPHA }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'RECIPIENT_ADDRESS_REQUIRED' });
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
  });

  it('uses a request address that names the same creditor, whatever its capitalisation', async () => {
    findCreditorAddressMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    const response = await POST(post(url, { ...BASE, disputeItems: [entry('i-a', 'ALPHA   Collections')], recipientAddress: ALPHA }));

    expect(response.status).toBe(200);
    expect(addressOf(generateUniqueDisputeLetterMock)).toMatchObject({ street: '1 Alpha Way' });
  });

  it('refuses with RECIPIENT_ADDRESS_REQUIRED when nothing resolves, and for an invalid state or ZIP', async () => {
    findCreditorAddressMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    const none = await POST(post(url, { ...BASE, disputeItems: [entry('i-a', 'Alpha Collections')] }));
    const invalid = await POST(post(url, {
      ...BASE, disputeItems: [entry('i-a', 'Alpha Collections')], recipientAddress: { ...ALPHA, state: 'ZZ', zip: '12' },
    }));

    for (const response of [none, invalid]) {
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ code: 'RECIPIENT_ADDRESS_REQUIRED' });
    }
  });

  it('does not accept a request address that carries no creditor name', async () => {
    const { normalizedName: _name, ...nameless } = ALPHA;
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    const resolved = await POST(post(url, { ...BASE, disputeItems: [entry('i-b', 'Beta Recovery')], recipientAddress: nameless }));
    expect(resolved.status).toBe(200);
    expect(addressOf(generateUniqueDisputeLetterMock)).toMatchObject({ street: '2 Beta Road' });

    findCreditorAddressMock.mockResolvedValue(null);
    const refused = await POST(post(url, { ...BASE, disputeItems: [entry('i-b', 'Beta Recovery')], recipientAddress: nameless }));
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toMatchObject({ code: 'RECIPIENT_ADDRESS_REQUIRED' });
  });

  it('refuses a recipientName that is not the item\'s creditor instead of redirecting the letter', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    const response = await POST(post(url, { ...BASE, disputeItems: [entry('i-b', 'Beta Recovery')], recipientName: 'Alpha Collections' }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'RECIPIENT_NAME_MISMATCH' });
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();

    const same = await POST(post(url, { ...BASE, disputeItems: [entry('i-b', 'Beta Recovery')], recipientName: ' beta   RECOVERY ' }));
    expect(same.status).toBe(200);
  });

  it('refuses a combined letter whose items have different creditors', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    const response = await POST(post(url, {
      ...BASE, combineItems: true, disputeItems: [entry('i-a', 'Alpha Collections'), entry('i-b', 'Beta Recovery')],
    }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'MIXED_RECIPIENTS' });
    expect(generateMultiItemDisputeLetterMock).not.toHaveBeenCalled();
  });

  it('allows a combined letter whose items share one creditor', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    const response = await POST(post(url, {
      ...BASE, combineItems: true, disputeItems: [entry('i-1', 'Alpha Collections'), entry('i-2', 'alpha collections')],
    }));

    expect(response.status).toBe(200);
    expect(addressOf(generateMultiItemDisputeLetterMock)).toMatchObject({ street: '1 Alpha Way' });
  });

  it('applies the same rules to a direct_dispute with a bureau methodology', async () => {
    findCreditorAddressMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    const response = await POST(post(url, {
      ...BASE, methodology: 'factual', disputeType: 'direct_dispute', targetRecipient: undefined, disputeItems: [entry('i-a', 'Alpha Collections')],
    }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'RECIPIENT_ADDRESS_REQUIRED' });
  });
});

describe('POST /api/workspace/disputes: recipient address', () => {
  const createUrl = 'http://localhost/api/workspace/disputes';
  const create = (extra: Record<string, unknown> = {}) => post(createUrl, {
    ...BASE, disputeReason: 'Please validate this debt', itemKind: 'inquiry', itemId: 'inq-1', ...extra,
  });

  beforeEach(() => {
    rowsByTable.set(inquiryDisputes, [{ id: 'inq-1', clientId: 'client-1', creditorName: 'Beta Recovery', inquiryType: 'collection', inquiryDate: null }]);
  });

  it('uses the item\'s own creditor address, not a request address for another creditor', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/route');

    await POST(create({ recipientAddress: ALPHA }));

    expect(addressOf(generateUniqueDisputeLetterMock)).toMatchObject({ street: '2 Beta Road' });
  });

  it('audits the decrypted read of a personal-information value', async () => {
    rowsByTable.set(personalInfoDisputes, [{ id: 'pi-1', clientId: 'client-1', type: 'address', value: '742 Evergreen Terrace', bureau: 'experian' }]);
    const { POST } = await import('@/app/api/workspace/disputes/route');

    await POST(post(createUrl, {
      clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'], disputeReason: 'Not mine',
      itemKind: 'personal_info', itemId: 'pi-1',
    }));

    expect(recordSensitiveReadMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'client_record', clientId: 'client-1', actorUserId: 'admin-1' }));
  });

  it('refuses with 422 PERSONAL_INFO_UNREADABLE when the stored personal value cannot be decrypted', async () => {
    rowsByTable.set(personalInfoDisputes, [{ id: 'pi-1', clientId: 'client-1', type: 'address', value: '[decryption-failed]', bureau: 'experian' }]);
    const { POST } = await import('@/app/api/workspace/disputes/route');

    const response = await POST(post(createUrl, {
      clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'], disputeReason: 'Not mine',
      itemKind: 'personal_info', itemId: 'pi-1',
    }));

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({ code: 'PERSONAL_INFO_UNREADABLE' });
    expect(persistMock).not.toHaveBeenCalled();
  });

  it('falls back to the saved address when the request address has a non-string name', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/route');

    await POST(create({ recipientAddress: { ...BOOK['beta recovery'], normalizedName: 42 } }));

    expect(addressOf(generateUniqueDisputeLetterMock)).toMatchObject({ street: '2 Beta Road' });
  });

  it('refuses a recipientName that is not the item\'s creditor', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/route');

    const response = await POST(create({ recipientName: 'Alpha Collections' }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'RECIPIENT_NAME_MISMATCH' });
  });

  it('refuses with RECIPIENT_ADDRESS_REQUIRED when no address resolves', async () => {
    findCreditorAddressMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/disputes/route');

    const response = await POST(create({ recipientAddress: ALPHA }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'RECIPIENT_ADDRESS_REQUIRED' });
  });
});

describe('dunning notice date on generate-letter', () => {
  const stored = () => persistMock.mock.calls[0][0].dunningNoticeDate;
  const generate = async (extra: Record<string, unknown>) => {
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    return POST(post(url, { ...BASE, disputeItems: [entry('i-a', 'Alpha Collections')], ...extra }));
  };

  it('keeps the stored date when a regeneration does not send one', async () => {
    expect((await generate({})).status).toBe(200);
    expect(persistMock.mock.calls[0][0]).toHaveProperty('dunningNoticeDate', undefined);
    expect(stored()).toBeUndefined();
  });

  it('stores a date that is sent, and clears it only for an explicit null', async () => {
    await generate({ dunningNoticeDate: '2026-11-01' });
    expect(stored()).toEqual(new Date('2026-11-01T00:00:00.000Z'));

    persistMock.mockClear();
    await generate({ dunningNoticeDate: null });
    expect(stored()).toBeNull();
  });

  it('records the date already on file for the same recipient, and gives the letter none', async () => {
    rowsByTable.set(disputes, [{ creditorName: 'ALPHA COLLECTIONS', dunningNoticeDate: new Date('2026-10-01T00:00:00.000Z') }]);
    await generate({});
    expect(generateUniqueDisputeLetterMock.mock.calls[0][0]).not.toHaveProperty('dunningNoticeDate');
    expect(stored()).toEqual(new Date('2026-10-01T00:00:00.000Z'));
  });

  it('decrypts the recorded creditor name before matching it to the recipient', async () => {
    decryptDisputeMock.mockImplementation((data: unknown) => {
      const row = data as { creditorName?: string };
      return row.creditorName === 'enc:alpha' ? { ...row, creditorName: 'Alpha Collections' } : data;
    });
    rowsByTable.set(disputes, [{ creditorName: 'enc:alpha', dunningNoticeDate: new Date('2026-10-01T00:00:00.000Z') }]);
    await generate({});
    expect(generateUniqueDisputeLetterMock.mock.calls[0][0]).not.toHaveProperty('dunningNoticeDate');
    decryptDisputeMock.mockImplementation((data: unknown) => data);
  });

  it('never applies one date to a letter covering several debts', async () => {
    rowsByTable.set(disputes, [{ creditorName: 'Alpha Collections', itemId: null, negativeItemId: null, letterContextSnapshot: JSON.stringify({ items: [{ id: 'i-1' }, { id: 'i-2' }] }), dunningNoticeDate: new Date('2026-10-01T00:00:00.000Z') }]);
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    const several = { ...BASE, combineItems: true, disputeItems: [entry('i-1', 'Alpha Collections'), entry('i-2', 'alpha collections')] };

    expect((await POST(post(url, several))).status).toBe(200);
    expect(generateMultiItemDisputeLetterMock.mock.calls[0][0]).not.toHaveProperty('dunningNoticeDate');
    expect(persistMock.mock.calls[0][0]).toMatchObject({ creditorName: 'Alpha Collections', dunningNoticeDate: undefined });
    expect(persistMock.mock.calls[0][0].items.map((item: { id: string }) => item.id)).toEqual(['i-1', 'i-2']);

    persistMock.mockClear();
    expect((await POST(post(url, { ...several, dunningNoticeDate: '2026-11-01' }))).status).toBe(400);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it('takes a notice date only for debt validation', async () => {
    expect((await generate({ methodology: 'goodwill', dunningNoticeDate: '2026-11-01' })).status).toBe(400);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it('never reuses a date recorded for a different creditor', async () => {
    rowsByTable.set(disputes, [{ creditorName: 'Beta Recovery', dunningNoticeDate: new Date('2026-10-01T00:00:00.000Z') }]);
    await generate({});
    expect(generateUniqueDisputeLetterMock.mock.calls[0][0]).not.toHaveProperty('dunningNoticeDate');
    expect(stored()).toBeUndefined();
  });

  it('prefers the date in the request, and an explicit null skips the recorded date', async () => {
    rowsByTable.set(disputes, [{ creditorName: 'Alpha Collections', dunningNoticeDate: new Date('2026-10-01T00:00:00.000Z') }]);
    await generate({ dunningNoticeDate: '2026-11-01' });
    expect(generateUniqueDisputeLetterMock.mock.calls[0][0]).not.toHaveProperty('dunningNoticeDate');
    expect(stored()).toEqual(new Date('2026-11-01T00:00:00.000Z'));

    generateUniqueDisputeLetterMock.mockClear();
    persistMock.mockClear();
    await generate({ dunningNoticeDate: null });
    expect(generateUniqueDisputeLetterMock.mock.calls[0][0]).not.toHaveProperty('dunningNoticeDate');
    expect(stored()).toBeNull();
  });

  it('refuses a date that is not a date', async () => {
    const response = await generate({ dunningNoticeDate: 'last tuesday' });
    expect(response.status).toBe(400);
    expect(persistMock).not.toHaveBeenCalled();
  });
});
