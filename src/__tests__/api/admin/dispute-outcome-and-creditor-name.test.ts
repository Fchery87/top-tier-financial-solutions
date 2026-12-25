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
vi.mock('@/lib/client-documents/evidence', () => ({ loadEvidenceDocuments: vi.fn() }));
vi.mock('@/lib/evidence-documents', async (importOriginal) => ({ ...(await importOriginal<object>()), isControlledEvidenceDocumentKey: () => true }));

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

  it('records one row, with the creditor name encrypted, when the locked row has no outcome yet', async () => {
    dbMock.select
      .mockReturnValueOnce(chain([dispute]))
      .mockReturnValueOnce(chain([{ outcome: null, responseDeadline: new Date('2026-10-01T00:00:00.000Z') }]))
      .mockReturnValue(chain([{ ...dispute, outcome: 'no_response' }]));

    expect((await put()).status).toBe(200);
    expect(outcomeRows()).toHaveLength(1);
    const stored = String(outcomeRows()[0].values.creditorName);
    expect(stored).toMatch(/^v3:/);
    const { readableCreditorName } = await import('@/lib/db-encryption');
    expect(readableCreditorName(stored)).toBe('Acme Bank');
  });

  it.each([
    ['bureau', { escalationPath: 'bureau' }, 'experian'],
    ['collector', { escalationPath: 'collector' }, null],
    ['cfpb escalationPath', { escalationPath: 'cfpb' }, null],
    ['cfpb policyDecision', { escalationPath: null, policyDecision: JSON.stringify({ targetRecipient: 'cfpb' }) }, null],
    ['unreadable policyDecision', { escalationPath: null, policyDecision: '{broken' }, 'experian'],
  ])('names a bureau only for a letter sent to one (%s)', async (_label, fields, bureau) => {
    Object.assign(dispute, fields);
    dbMock.select
      .mockReturnValueOnce(chain([dispute]))
      .mockReturnValueOnce(chain([{ outcome: null, responseDeadline: new Date('2026-10-01T00:00:00.000Z') }]))
      .mockReturnValue(chain([{ ...dispute, outcome: 'no_response' }]));

    expect((await put()).status).toBe(200);
    expect(outcomeRows()[0].values.bureau).toBe(bureau);
  });

  it('records nothing when a concurrent request saved the same outcome before the lock was taken', async () => {
    dbMock.select
      .mockReturnValueOnce(chain([dispute]))
      .mockReturnValueOnce(chain([{ outcome: 'no_response', responseDeadline: new Date('2026-10-01T00:00:00.000Z') }]))
      .mockReturnValue(chain([{ ...dispute, outcome: 'no_response' }]));

    expect((await put()).status).toBe(200);
    expect(outcomeRows()).toHaveLength(0);
  });

  it.each([
    ['inquiry', 'Acme Bank'],
    ['personal_info', null],
    ['secondary_bureau', null],
  ])('records a response on a %s dispute, keeping only real creditor names in outcomes', async (itemKind, creditorName) => {
    dbMock.select
      .mockReturnValueOnce(chain([{ ...dispute, itemKind }]))
      .mockReturnValueOnce(chain([{ outcome: null, responseDeadline: new Date('2026-10-01T00:00:00.000Z') }]))
      .mockReturnValue(chain([{ ...dispute, itemKind, outcome: 'no_response' }]));

    expect((await put()).status).toBe(200);
    const { readableCreditorName } = await import('@/lib/db-encryption');
    expect(readableCreditorName(outcomeRows()[0].values.creditorName as string | null)).toBe(creditorName);
  });

  const RESPONDED = 'No response cannot be recorded on a dispute that already has a response';
  const past = new Date('2026-10-01T00:00:00.000Z');
  it.each([
    ['is recorded as deleted', { outcome: 'deleted' }, {}],
    ['has a received response and no outcome', { responseReceivedAt: past }, {}],
    ['was answered between the check and the lock', {}, { responseReceivedAt: past }],
    ['got an outcome between the check and the lock', {}, { outcome: 'verified' }],
  ])('refuses no_response when the dispute %s', async (_label, atCheck, atLock) => {
    dbMock.select
      .mockReturnValueOnce(chain([{ ...dispute, ...atCheck }]))
      .mockReturnValueOnce(chain([{ outcome: null, responseDeadline: past, ...atCheck, ...atLock }]))
      .mockReturnValue(chain([dispute]));

    const response = await put();

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: RESPONDED });
    expect(inserted).toEqual([]);
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(emailMock).not.toHaveBeenCalled();
  });

  it.each(['no_response', 'verified'])('still records a new row when %s is corrected to a real outcome', async (from) => {
    const stored = { ...dispute, outcome: from };
    dbMock.select.mockReturnValueOnce(chain([stored])).mockReturnValueOnce(chain([{ outcome: from, responseDeadline: past }])).mockReturnValue(chain([stored]));
    const { loadEvidenceDocuments } = await import('@/lib/client-documents/evidence');
    vi.mocked(loadEvidenceDocuments).mockResolvedValue([{ id: 'doc-1', fileUrl: 'portal-documents/u/r.pdf' }] as never);
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');

    const response = await PUT(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1', { method: 'PUT', body: JSON.stringify({ outcome: 'deleted', responseReceivedAt: '2026-10-05T00:00:00.000Z', responseDocumentId: 'doc-1' }) }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );

    expect(response.status).toBe(200);
    expect(outcomeRows()[0].values.outcome).toBe('deleted');
  });

  it.each(['draft', 'ready'])('refuses to take a sent dispute back to %s with 409', async (status) => {
    dbMock.select.mockReturnValue(chain([{ ...dispute, sentAt: new Date('2026-09-01T00:00:00.000Z') }]));
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    const response = await PUT(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1', { method: 'PUT', body: JSON.stringify({ status }) }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'A sent dispute cannot go back to draft or ready' });
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  it('accepts an edit that repeats the stored status of an older sent dispute', async () => {
    dbMock.select.mockReturnValue(chain([{ ...dispute, status: 'ready', sentAt: new Date('2026-09-01T00:00:00.000Z') }]));
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    const response = await PUT(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1', { method: 'PUT', body: JSON.stringify({ status: 'ready', responseNotes: 'Updated' }) }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );
    expect(response.status).toBe(200);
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

describe('PUT /api/workspace/disputes/[id] decides emails and history from the locked row', () => {
  const stale = () => ({
    id: 'dispute-1', clientId: 'client-1', bureau: 'experian', round: 1, status: 'sent', outcome: null, responseReceivedAt: null,
    sentAt: new Date('2026-09-01T00:00:00.000Z'), negativeItemId: null, creditorName: null, escalationHistory: null,
  });
  let written: Record<string, unknown>[];

  beforeEach(() => {
    vi.resetAllMocks();
    written = [];
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
    dbMock.update.mockReturnValue({ set: (values: Record<string, unknown>) => ({ where: async () => { written.push(values); } }) });
    dbMock.insert.mockReturnValue({ values: async () => undefined });
  });

  const put = async (body: Record<string, unknown>) => {
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    return PUT(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1', { method: 'PUT', body: JSON.stringify(body) }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );
  };

  it('sends no second response_received email when the response was recorded before the lock', async () => {
    const locked = { outcome: 'verified', responseReceivedAt: new Date('2026-09-20T00:00:00.000Z'), sentAt: stale().sentAt, escalationHistory: null };
    dbMock.select.mockReturnValueOnce(chain([stale()])).mockReturnValue(chain([locked]));
    const { loadEvidenceDocuments } = await import('@/lib/client-documents/evidence');
    vi.mocked(loadEvidenceDocuments).mockResolvedValue([{ id: 'doc-1', fileUrl: 'portal-documents/u/r.pdf' }] as never);

    const response = await put({ outcome: 'verified', responseReceivedAt: '2026-09-20T00:00:00.000Z', responseDocumentId: 'doc-1' });

    expect(response.status).toBe(200);
    expect(emailMock).not.toHaveBeenCalled();
  });

  it('appends to the history as it is once locked', async () => {
    const history = JSON.stringify([{ action: 'from_the_other_request' }]);
    dbMock.select
      .mockReturnValueOnce(chain([stale()]))
      .mockReturnValueOnce(chain([{ outcome: null, responseReceivedAt: null, sentAt: stale().sentAt, escalationHistory: history }]))
      .mockReturnValue(chain([stale()]));

    expect((await put({ responseNotes: 'Called' })).status).toBe(200);

    expect(JSON.parse(String(written[0].escalationHistory)).map((entry: { action: string }) => entry.action))
      .toEqual(['from_the_other_request', 'updated']);
  });
});
