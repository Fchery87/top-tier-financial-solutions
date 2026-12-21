vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { disputeOutcomes } from '@/db/schema';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), delete: vi.fn(), transaction: vi.fn(), execute: vi.fn() }));
const emailMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'admin-1', email: 'admin@example.com' })) }));
vi.mock('@/lib/email-service', () => ({ triggerAutomation: emailMock }));
vi.mock('@/lib/portal-session', () => ({ getPortalSessionUser: vi.fn(async () => ({ id: 'user-1' })) }));
vi.mock('@/lib/portal/client', () => ({ findPortalClientId: vi.fn(async () => 'client-1') }));

const KEY = 'ab'.repeat(32);
const previousKey = process.env.ENCRYPTION_KEY;
beforeAll(() => { process.env.ENCRYPTION_KEY = KEY; });
afterAll(() => {
  if (previousKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = previousKey;
});

/** A query chain that resolves to `result` wherever it is awaited. */
function chain(result: unknown[]) {
  const node: Record<string, unknown> = {};
  for (const method of ['from', 'where', 'limit', 'orderBy', 'for', 'innerJoin', 'leftJoin']) node[method] = () => node;
  node.then = (resolve: (value: unknown[]) => unknown, reject: (error: unknown) => unknown) => Promise.resolve(result).then(resolve, reject);
  return node;
}

async function encrypted(value: string) {
  const { encryptCreditorName } = await import('@/lib/db-encryption');
  return encryptCreditorName(value)!;
}

describe('PUT /api/workspace/disputes/[id] outcomes', () => {
  let inserted: Array<{ table: unknown; values: Record<string, unknown> }>;
  let dispute: Record<string, unknown>;

  beforeEach(async () => {
    vi.resetAllMocks();
    inserted = [];
    dispute = {
      id: 'dispute-1', clientId: 'client-1', bureau: 'experian', round: 1, status: 'sent', outcome: null,
      sentAt: new Date('2026-09-01T00:00:00.000Z'), responseDeadline: new Date('2026-10-01T00:00:00.000Z'),
      negativeItemId: null, creditorName: await encrypted('Acme Bank'), escalationHistory: null,
    };
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
    dbMock.update.mockReturnValue({ set: () => ({ where: async () => undefined }) });
    dbMock.insert.mockImplementation((table: unknown) => ({ values: async (values: Record<string, unknown>) => { inserted.push({ table, values }); } }));
  });

  const put = async () => {
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    return PUT(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1', { method: 'PUT', body: JSON.stringify({ outcome: 'no_response' }) }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );
  };
  const outcomeRows = () => inserted.filter((row) => row.table === disputeOutcomes);

  it('records one row, with the creditor name readable, when the locked row has no outcome yet', async () => {
    dbMock.select
      .mockReturnValueOnce(chain([dispute]))
      .mockReturnValueOnce(chain([{ outcome: null }]))
      .mockReturnValue(chain([{ ...dispute, outcome: 'no_response' }]));

    expect((await put()).status).toBe(200);
    expect(outcomeRows()).toHaveLength(1);
    expect(outcomeRows()[0].values.creditorName).toBe('Acme Bank');
  });

  it('records nothing when a concurrent request saved the same outcome before the lock was taken', async () => {
    dbMock.select
      .mockReturnValueOnce(chain([dispute]))
      .mockReturnValueOnce(chain([{ outcome: 'no_response' }]))
      .mockReturnValue(chain([{ ...dispute, outcome: 'no_response' }]));

    expect((await put()).status).toBe(200);
    expect(outcomeRows()).toHaveLength(0);
  });

  it('records a new row when the outcome really changed', async () => {
    dbMock.select
      .mockReturnValueOnce(chain([{ ...dispute, outcome: 'verified' }]))
      .mockReturnValueOnce(chain([{ outcome: 'verified' }]))
      .mockReturnValue(chain([{ ...dispute, outcome: 'no_response' }]));

    expect((await put()).status).toBe(200);
    expect(outcomeRows()).toHaveLength(1);
  });

  it('refuses reasonCodes edits after the dispute was sent with 409', async () => {
    dbMock.select.mockReturnValue(chain([dispute]));
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    const response = await PUT(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1', { method: 'PUT', body: JSON.stringify({ reasonCodes: ['not_mine'] }) }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Reason codes are immutable after a dispute is sent' });
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  it.each([
    ['sent', { status: 'sent', sentAt: new Date('2026-09-01T00:00:00.000Z') }],
    ['resolved', { status: 'resolved', sentAt: null }],
  ])('refuses DELETE of a %s dispute with 409', async (_label, state) => {
    dbMock.select.mockReturnValue(chain([{ ...dispute, ...state }]));
    const { DELETE } = await import('@/app/api/workspace/disputes/[id]/route');
    const response = await DELETE(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1', { method: 'DELETE' }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );
    expect(response.status).toBe(409);
    expect(dbMock.delete).not.toHaveBeenCalled();
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });
});

describe('encrypted disputes.creditor_name readers', () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it('shows the client the name, not ciphertext, in portal letters', async () => {
    const row = { id: 'dispute-1', bureau: 'experian', round: 1, status: 'draft', letterContent: 'Letter', creditorName: await encrypted('Acme Bank'), createdAt: new Date() };
    dbMock.select.mockReturnValueOnce(chain([row])).mockReturnValueOnce(chain([]));
    const { GET } = await import('@/app/api/portal/letters/route');
    const json = await (await GET()).json();
    expect(json.letters[0].creditor_name).toBe('Acme Bank');
  });

  it('locks a letter save with the readable creditor name', async () => {
    const { createDatabaseLetterTransaction } = await import('@/lib/dispute-letter-workflow');
    const tx = { execute: vi.fn(async () => ({ rows: [{ id: 'dispute-1', creditor_name: await encrypted('Acme Bank') }] })) };
    const locked = await createDatabaseLetterTransaction(tx as never).lockDispute('dispute-1');
    expect(locked?.creditorName).toBe('Acme Bank');
  });

  it('groups insights by the readable creditor name', async () => {
    const { encrypt } = await import('@/lib/encryption');
    // Two rows of one creditor carry different ciphertext; they must still be one group.
    const rows = [encrypt('Acme Bank'), encrypt('Acme Bank')].map((creditorName, index) => ({
      id: `dispute-${index}`, outcome: 'deleted', round: 1, methodology: 'factual', reasonCodes: null, creditorName,
      sentAt: null, createdAt: new Date(), updatedAt: new Date(), responseReceivedAt: null,
    }));
    dbMock.select.mockReturnValueOnce(chain(rows)).mockReturnValue(chain([]));
    const { GET } = await import('@/app/api/workspace/disputes/insights/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/disputes/insights'));
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).toContain('Acme Bank');
    expect(text).not.toContain('v3:');
  });
});
