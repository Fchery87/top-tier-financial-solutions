import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { clients, disputes, negativeItems } from '@/db/schema';

// Ticket 22 review: the real routes and letter generator refuse what the screens already hold back.
const rowsByTable = vi.hoisted(() => new Map<unknown, unknown[]>());
const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn() }));
const persistMock = vi.hoisted(() => vi.fn());
const findings = vi.hoisted(() => ({ reasonCodesByItem: {} as Record<string, string[]> }));

vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'admin-1', email: 'admin@example.com', role: 'super_admin' })) }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: vi.fn() }));
vi.mock('@/lib/rate-limit-middleware', () => ({ rateLimited: () => (handler: unknown) => handler }));
vi.mock('@/lib/rate-limit', () => ({ sensitiveLimiter: {} }));
vi.mock('@/lib/db-encryption', async (importOriginal) => {
  const same = (data: unknown) => data;
  return {
    ...(await importOriginal<typeof import('@/lib/db-encryption')>()),
    DECRYPTION_FAILED: '[decryption-failed]',
    readableCreditorName: (value: string) => value || null,
    readableDecryptedValue: (value: string | null | undefined) => value || null,
    decryptNegativeItemData: same,
    decryptCreditAccountData: same,
    decryptClientData: same,
    decryptDisputeData: same,
    decryptPersonalInfoDisputeData: same,
  };
});
vi.mock('@/lib/disputes/bureau-letter-reasons', () => ({
  bureauLetterReasons: async ({ reasonCodes }: { reasonCodes: string[] }) => ({
    reasonCodes: [...new Set([...reasonCodes, ...Object.values(findings.reasonCodesByItem).flat()])],
    metro2Violations: [], findingsByItem: {}, reasonCodesByItem: findings.reasonCodesByItem,
  }),
}));
vi.mock('@/lib/high-risk-claim-gate', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/high-risk-claim-gate')>();
  const { decideDisputePolicy } = await import('@/lib/dispute-policy-decision');
  return {
    ...real,
    decideHighRiskClaims: vi.fn(async ({ recipient, reasonCodes }: { recipient: Parameters<typeof decideDisputePolicy>[0]['recipient']; reasonCodes: string[] }) => {
      const policyDecision = decideDisputePolicy({ recipient, reasonCodes, hasEvidencePacket: false, hasClientFactualConfirmation: false });
      return policyDecision.approved ? { kind: 'approved', policyDecision, evidencePacketIds: [] } : { kind: 'not_approved', violations: policyDecision.violations };
    }),
  };
});
vi.mock('@/lib/parser-review-gate', () => ({ requireLatestApprovedReportForClient: vi.fn(async () => ({ allowed: true })) }));
vi.mock('@/lib/letter-consumer-identity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-consumer-identity')>()),
  tryLoadLetterConsumerIdentity: vi.fn(async () => ({ ok: true, identity: { fullName: 'Jane Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zip: '12207' } })),
}));
vi.mock('@/lib/disputes/effective-account-number', () => ({ loadEffectiveAccountNumbers: async () => new Map(), loadEffectiveAccountNumber: async () => null }));
vi.mock('@/lib/dispute-draft-generator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dispute-draft-generator')>()),
  persistGeneratedDisputeDraft: persistMock,
}));
vi.mock('@/lib/disputes/create-and-submit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/disputes/create-and-submit')>()),
  createDisputeDraft: persistMock,
}));
vi.mock('@/lib/creditor-address-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/creditor-address-store')>()),
  findCreditorAddress: vi.fn(async () => ({ normalizedName: 'x', street: '2 Beta Road', city: 'Dallas', state: 'TX', zip: '75201' })),
}));

const stored = (id: string, creditorName: string, itemType: string) => ({ id, clientId: 'client-1', creditAccountId: null, creditorName, originalCreditor: null, itemType, amount: 45000, onTransunion: true, disposition: 'disputable' });

async function call(path: 'disputes' | 'generate-letter', body: Record<string, unknown>) {
  const { POST } = path === 'disputes'
    ? await import('@/app/api/workspace/disputes/route')
    : await import('@/app/api/workspace/disputes/generate-letter/route');
  const response = await POST(new NextRequest(`http://localhost/api/workspace/${path}`, { method: 'POST', body: JSON.stringify(body) }));
  return { status: response.status, json: await response.json() };
}

beforeEach(() => {
  vi.clearAllMocks();
  findings.reasonCodesByItem = {};
  rowsByTable.clear();
  rowsByTable.set(clients, [{ id: 'client-1', userId: null, firstName: 'Jane', lastName: 'Client' }]);
  rowsByTable.set(disputes, [{ id: 'dispute-9', policyDecision: null }]);
  dbMock.select.mockImplementation(() => ({ from: (table: unknown) => queryChain(rowsByTable.get(table) ?? []) }));
  dbMock.update.mockImplementation(() => queryChain(undefined));
  dbMock.insert.mockImplementation(() => queryChain(undefined));
  persistMock.mockResolvedValue({ disputeId: 'dispute-9', revision: 1, serviceEngagementId: null });
});

const quick = { clientId: 'client-1', negativeItemId: 'n-1', bureau: 'transunion', disputeReason: 'Please consider this.', disputeType: 'goodwill', methodology: 'goodwill', targetRecipient: 'furnisher', reasonCodes: [] };
const wizardGoodwill = { clientId: 'client-1', bureau: 'transunion', targetRecipient: 'creditor', methodology: 'goodwill', reasonCodes: [], disputeItems: [{ id: 'n-1', kind: 'tradeline', creditorName: 'Alpha', itemType: 'late_payment' }] };

describe('goodwill for a collection', () => {
  it.each([
    ['disputes', quick],
    ['generate-letter', wizardGoodwill],
    ['generate-letter', { ...wizardGoodwill, combineItems: true }],
  ] as const)('is refused by %s from the stored item type', async (path, body) => {
    rowsByTable.set(negativeItems, [stored('n-1', 'Alpha Collections', 'collection')]);
    const { status, json } = await call(path, body);

    expect(status).toBe(400);
    expect(json.error).toBe('A goodwill letter cannot be written for a collection account. Choose another strategy.');
    expect(persistMock).not.toHaveBeenCalled();
  });

  it.each([['disputes', quick], ['generate-letter', wizardGoodwill]] as const)('%s writes it with no reason for another account', async (path, body) => {
    rowsByTable.set(negativeItems, [stored('n-1', 'Alpha Bank', 'late_payment')]);
    const { status } = await call(path, body);

    expect(status).toBeLessThan(300);
    expect(persistMock.mock.calls[0][0]).toMatchObject({ reasonCodes: [] });
    expect(persistMock.mock.calls[0][0].letterContent).toContain('Goodwill Adjustment Request');
  });
});

describe('a combined template letter', () => {
  const entry = (id: string) => ({ id, kind: 'tradeline', creditorName: id === 'n-1' ? 'Alpha Lending' : 'Beta Bank', itemType: 'late_payment' });
  const body = { clientId: 'client-1', bureau: 'transunion', targetRecipient: 'bureau', methodology: 'factual', combineItems: true, reasonCodes: ['wrong_balance'], disputeItems: [entry('n-1'), entry('n-2')] };
  beforeEach(() => rowsByTable.set(negativeItems, [stored('n-1', 'Alpha Lending', 'late_payment'), stored('n-2', 'Beta Bank', 'late_payment')]));

  it.each([
    ['one account is missing from the list', { reasonCodesByItem: { 'n-1': ['wrong_balance'] } }],
    ['one account has only unknown codes', { reasonCodesByItem: { 'n-1': ['wrong_balance'], 'n-2': ['foo'] } }],
    ['no list is sent', {}],
  ])('is refused when %s', async (_name, extra) => {
    const { status, json } = await call('generate-letter', { ...body, ...extra });

    expect(status).toBe(400);
    expect(json).toMatchObject({ code: 'REASON_REQUIRED', error: expect.stringContaining('Beta Bank') });
    expect(persistMock).not.toHaveBeenCalled();
  });

  it('accepts an account whose reason comes from a recorded finding', async () => {
    findings.reasonCodesByItem = { 'n-2': ['wrong_status'] };
    const { status } = await call('generate-letter', { ...body, reasonCodesByItem: { 'n-1': ['wrong_balance'] } });

    expect(status).toBe(200);
  });

  it('accepts one account that carries the request codes, as a single letter does', async () => {
    expect((await call('generate-letter', { ...body, disputeItems: [entry('n-1')] })).status).toBe(200);
  });

  it('names all four staff facts when one is refused', async () => {
    const { json } = await call('generate-letter', { ...body, staffFactsByItem: { 'n-1': { other: 'x' } } });

    expect(json.error).toBe('Only a wrong field, a frivolous-notice reason, this item\u2019s earlier result and that a possible match is a different item may be entered for each item');
  });
});

describe('the quick form route', () => {
  it('does not count an unknown code as a reason', async () => {
    rowsByTable.set(negativeItems, [stored('n-1', 'Alpha Bank', 'late_payment')]);
    const { status, json } = await call('disputes', { ...quick, disputeType: 'standard', methodology: undefined, targetRecipient: 'bureau', reasonCodes: ['foo'] });

    expect(status).toBe(400);
    expect(json.error).toBe('At least one reason code is required');
    expect(persistMock).not.toHaveBeenCalled();
  });
});
