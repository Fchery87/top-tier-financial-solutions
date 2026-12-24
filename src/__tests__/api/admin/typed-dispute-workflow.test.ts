vi.mock('@/lib/disputes/bureau-letter-facts', () => import('@/__tests__/fixtures/bureau-letter-no-history'));
vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { ALL_BUREAU_IDS, SECONDARY_BUREAU_IDS } from '@/lib/typed-dispute-items';
import { getSecondaryBureau } from '@/lib/secondary-bureaus';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
const createDraftMock = vi.hoisted(() => vi.fn());
const generateMock = vi.hoisted(() => vi.fn());
const auditReadMock = vi.hoisted(() => vi.fn());
const recommendMock = vi.hoisted(() => Object.assign(vi.fn(), { actual: undefined as unknown as (input: unknown) => unknown }));
vi.mock('@/lib/response-review-recommendation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/response-review-recommendation')>();
  recommendMock.actual = actual.getResponseReviewRecommendation as (input: unknown) => unknown;
  return { ...actual, getResponseReviewRecommendation: recommendMock };
});

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'staff-1', email: 's@example.com' })) }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: vi.fn() }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: auditReadMock }));
vi.mock('@/lib/rate-limit-middleware', () => ({ rateLimited: () => (handler: unknown) => handler }));
vi.mock('@/lib/parser-review-gate', () => ({ requireLatestApprovedReportForClient: vi.fn(async () => ({ allowed: true })) }));
vi.mock('@/lib/ai-letter-generator', () => ({ generateUniqueDisputeLetter: generateMock }));
vi.mock('@/lib/letter-generation-library', () => ({ selectLibraryForGeneration: vi.fn(async () => ({})) }));
vi.mock('@/lib/dispute-evidence', async (importOriginal) => ({ ...(await importOriginal<object>()), findAwaitingClientConfirmation: vi.fn(async () => null) }));
vi.mock('@/lib/letter-consumer-identity', async (importOriginal) => ({ ...(await importOriginal<object>()), tryLoadLetterConsumerIdentity: vi.fn(async () => ({ ok: true, identity: { name: 'Test Client' } })) }));
vi.mock('@/lib/disputes/create-and-submit', () => ({ createDisputeDraft: createDraftMock, disputeRefusalResponse: () => null }));
vi.mock('@/lib/dispute-escalation-decision', () => ({ decideEscalation: vi.fn(), loadDisputeChain: vi.fn(async () => []) }));

const previousKey = process.env.ENCRYPTION_KEY;
beforeAll(() => { process.env.ENCRYPTION_KEY = 'ab'.repeat(32); });
afterAll(() => {
  if (previousKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = previousKey;
});

beforeEach(() => {
  vi.resetAllMocks();
  recommendMock.mockImplementation((input) => recommendMock.actual(input));
  generateMock.mockResolvedValue({ letter: 'Letter', source: 'ai' });
  createDraftMock.mockResolvedValue({ disputeId: 'draft-1' });
  dbMock.transaction.mockImplementation(async (run: (tx: typeof dbMock) => unknown) => run(dbMock));
});

const selects = (...results: unknown[][]) => results.forEach((rows) => dbMock.select.mockReturnValueOnce(queryChain(rows)));

describe('quick-redispute for round-0 and secondary-bureau disputes', () => {
  const dispute = (patch: Record<string, unknown>) => ({
    id: 'dispute-1', clientId: 'client-1', serviceEngagementId: 'eng-1', negativeItemId: null, bureau: 'experian', round: 1,
    outcome: 'no_response', responseDeadline: new Date('2026-02-01T00:00:00.000Z'), autoSelected: false, ...patch,
  });
  const post = async () => {
    const { POST } = await import('@/app/api/workspace/disputes/[id]/quick-redispute/route');
    return POST(new NextRequest('http://localhost/x', { method: 'POST' }), { params: Promise.resolve({ id: 'dispute-1' }) });
  };
  const draft = () => createDraftMock.mock.calls[0][0];
  const start = (patch: Record<string, unknown>, ...subject: unknown[][]) => selects(
    [dispute(patch)], [], [{ id: 'client-1' }], ...subject, [{ id: 'draft-1', round: 2, status: 'draft' }],
  );

  it('drafts round 2 for an inquiry dispute, naming the inquiry creditor', async () => {
    const { encryptCreditorName } = await import('@/lib/db-encryption');
    start({ itemKind: 'inquiry', itemId: 'inq-1' }, [{ id: 'inq-1', clientId: 'client-1', creditorName: encryptCreditorName('Acme Auto'), inquiryType: 'hard', inquiryDate: null }]);
    expect((await post()).status).toBe(200);
    expect(draft()).toMatchObject({ itemKind: 'inquiry', itemId: 'inq-1', negativeItemId: null, bureau: 'experian', round: 2, creditorName: 'Acme Auto', priorDisputeId: 'dispute-1' });
    expect(draft().items[0]).toMatchObject({ kind: 'inquiry', creditorName: 'Acme Auto' });
  });

  it('drafts round 2 for a personal-information dispute from the stored value and audits the read', async () => {
    const { encrypt } = await import('@/lib/encryption');
    start({ itemKind: 'personal_info', itemId: 'pi-1' }, [{ id: 'pi-1', clientId: 'client-1', type: 'address', value: encrypt('1 Old Road') }]);
    expect((await post()).status).toBe(200);
    expect(generateMock.mock.calls[0][0].itemData).toMatchObject({ creditorName: 'Personal Information', disputedValue: '1 Old Road' });
    expect(draft()).toMatchObject({ itemKind: 'personal_info', itemId: 'pi-1', creditorName: 'Personal Information', accountNumber: null });
    expect(auditReadMock).toHaveBeenCalledWith(dbMock, expect.objectContaining({ clientId: 'client-1', kind: 'client_record' }));
  });

  it.each(SECONDARY_BUREAU_IDS)('drafts round 2 for a %s dispute, naming the agency', async (agency) => {
    start({ itemKind: 'secondary_bureau', itemId: agency, bureau: agency });
    expect((await post()).status).toBe(200);
    expect(draft()).toMatchObject({ itemKind: 'secondary_bureau', itemId: agency, bureau: agency, creditorName: getSecondaryBureau(agency)!.name });
  });

  it.each(['inquiry', 'personal_info'])('answers 404 for a %s row that is not the client\'s', async (itemKind) => {
    const { encrypt } = await import('@/lib/encryption');
    const foreign = { id: 'foreign', clientId: 'client-2', creditorName: 'Other Bank', type: 'address', value: encrypt('9 Other Road'), inquiryType: 'hard', inquiryDate: null };
    start({ itemKind, itemId: 'foreign' });
    // Stands in for the database: the other client's row comes back unless the query is limited to this client.
    dbMock.select.mockReset();
    selects([dispute({ itemKind, itemId: 'foreign' })], [], [{ id: 'client-1' }]);
    dbMock.select.mockReturnValueOnce({ from: () => ({ where: (condition: SQL) => {
      const limitedToClient = new PgDialect().sqlToQuery(condition).params.includes('client-1');
      return queryChain(limitedToClient ? [] : [foreign]);
    } }) });
    expect((await post()).status).toBe(404);
    expect(createDraftMock).not.toHaveBeenCalled();
  });

  it.each([
    ['inquiry', 'inq-1', 'experian'],
    ['secondary_bureau', 'innovis', 'innovis'],
  ])('blocks a high-risk claim on a %s dispute with no confirmed packet', async (itemKind, itemId, bureau) => {
    recommendMock.mockReturnValue({ kind: 'create_next_draft', plan: { nextRound: 2, targetRecipient: 'bureau', disputeType: 'standard', methodology: 'factual', reasonCodes: ['identity_theft'], customReason: 'x' } });
    dbMock.select.mockReturnValue(queryChain([]));
    start({ itemKind, itemId, bureau }, ...(itemKind === 'inquiry' ? [[{ id: 'inq-1', clientId: 'client-1', creditorName: 'Acme Auto' }]] : []));

    expect((await post()).status).toBe(409);
    expect(generateMock).not.toHaveBeenCalled();
    expect(createDraftMock).not.toHaveBeenCalled();
  });

  it('refuses a bureau it has no address for', async () => {
    start({ itemKind: 'inquiry', itemId: 'inq-1', bureau: 'acme' }, [{ id: 'inq-1', clientId: 'client-1', creditorName: 'Acme Auto' }]);

    const response = await post();

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Unknown bureau' });
    expect(generateMock).not.toHaveBeenCalled();
    expect(createDraftMock).not.toHaveBeenCalled();
  });

  it('refuses a CFPB step for an item that is not a tradeline', async () => {
    start({ itemKind: 'inquiry', itemId: 'inq-1', round: 2 }, [{ id: 'inq-1', clientId: 'client-1', creditorName: 'Acme Auto' }]);
    expect((await post()).status).toBe(409);
    expect(createDraftMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/workspace/disputes for a secondary bureau', () => {
  it('addresses the letter content to the agency record, not "Unknown Creditor", and stores its name', async () => {
    selects([{ id: 'client-1' }], [{ id: 'draft-1' }]);
    dbMock.update.mockReturnValue(queryChain([]));
    const { POST } = await import('@/app/api/workspace/disputes/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes', { method: 'POST', body: JSON.stringify({
      clientId: 'client-1', itemKind: 'secondary_bureau', itemId: 'sagestream', bureau: 'sagestream', disputeReason: 'Not my data', reasonCodes: ['verification_required'],
    }) }));
    expect(response.status).toBeLessThan(300);
    const name = getSecondaryBureau('sagestream')!.name;
    expect(generateMock.mock.calls[0][0].itemData.creditorName).toBe(name);
    expect(createDraftMock.mock.calls[0][0]).toMatchObject({ creditorName: name });
  });
});

describe('next-round list with round-0 and secondary-bureau entries', () => {
  const entry = (itemKind: 'tradeline' | 'personal_info' | 'inquiry' | 'secondary_bureau', itemId: string, bureau: string) => ({
    negativeItemId: itemId, itemKind, itemId, bureaus: [bureau], reasonCode: 'not_mine', reasonText: 'Not mine',
    evidenceDocumentIds: [], addedById: 'staff-1', addedAt: '2026-01-01T00:00:00.000Z',
  });
  const entries = [entry('secondary_bureau', 'ars', 'ars'), entry('personal_info', 'pi-1', 'equifax'), entry('inquiry', 'inq-1', 'experian')];

  it('names every kind of entry', async () => {
    const { encryptCreditorName } = await import('@/lib/db-encryption');
    selects(
      [{ id: 'cycle-1', cycleNumber: 1, itemSelection: JSON.stringify(entries), engagementId: 'eng-1', serviceType: 'credit_restoration', openedAt: new Date() }],
      [{ id: 'pi-1', value: 'x', type: 'address' }],
      [{ id: 'inq-1', creditorName: encryptCreditorName('Acme Auto') }],
    );
    const { loadNextRound } = await import('@/lib/next-round-store');
    const view = await loadNextRound('client-1');
    if ('result' in view) throw new Error('refused');
    expect(view.items.map(item => [item.item_kind, item.creditor_name, item.item_type])).toEqual([
      ['secondary_bureau', getSecondaryBureau('ars')!.name, 'secondary_bureau'],
      ['personal_info', 'Personal Information', 'address'],
      ['inquiry', 'Acme Auto', 'inquiry'],
    ]);
  });

  it.each(entries.map(e => [e.itemKind, e.itemId, e.bureaus[0]]))('removes a %s entry', async (_kind, itemId, bureau) => {
    const written: Array<{ itemSelection: string }> = [];
    const row = { id: 'cycle-1', cycleNumber: 1, itemSelection: JSON.stringify(entries) };
    selects([], [{ ...row, engagementId: 'eng-1', serviceType: 'credit_restoration', openedAt: new Date() }], [row]);
    dbMock.update.mockReturnValue({ set: (values: { itemSelection: string }) => ({ where: async () => { written.push(values); } }) });
    const { DELETE } = await import('@/app/api/workspace/clients/[id]/next-round/route');
    const response = await DELETE(
      new NextRequest('http://localhost/x', { method: 'DELETE', body: JSON.stringify({ negative_item_id: itemId, bureaus: [bureau] }) }),
      { params: Promise.resolve({ id: 'client-1' }) },
    );
    expect(response.status).toBe(200);
    expect(JSON.parse(written[0].itemSelection).map((e: { itemId: string }) => e.itemId)).toEqual(entries.filter(e => e.itemId !== itemId).map(e => e.itemId));
  });

  const remove = async (stored: unknown[], body: object, drafts?: object[]) => {
    const written: Array<{ itemSelection: string }> = [];
    const cycle = (id: string, engagementId: string, openedAt: string) => ({ id, cycleNumber: 1, itemSelection: JSON.stringify(stored), engagementId, serviceType: 'credit_restoration', openedAt: new Date(openedAt) });
    const rows = drafts ?? [cycle('cycle-1', 'eng-1', '2026-01-01')];
    const locked: unknown[] = [];
    dbMock.select.mockReturnValueOnce(queryChain([])).mockReturnValueOnce(queryChain(rows))
      .mockReturnValueOnce({ from: () => ({ where: (condition: SQL) => {
        locked.push(...new PgDialect().sqlToQuery(condition).params);
        return queryChain([{ id: 'cycle-1', cycleNumber: 1, itemSelection: JSON.stringify(stored) }]);
      } }) });
    dbMock.update.mockReturnValue({ set: (values: { itemSelection: string }) => ({ where: async () => { written.push(values); } }) });
    const { DELETE } = await import('@/app/api/workspace/clients/[id]/next-round/route');
    const response = await DELETE(new NextRequest('http://localhost/x', { method: 'DELETE', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 'client-1' }) });
    return { response, written, locked };
  };

  it('removes the bureau from whichever entry of the item holds it, keeping the rest', async () => {
    const stored = [entry('inquiry', 'inq-1', 'transunion'), entry('inquiry', 'inq-1', 'experian'), entry('personal_info', 'pi-1', 'experian')];

    const { response, written } = await remove(stored, { negative_item_id: 'inq-1', bureaus: ['experian'] });

    expect(response.status).toBe(200);
    expect(JSON.parse(written[0].itemSelection).map((e: { itemId: string; bureaus: string[] }) => [e.itemId, e.bureaus])).toEqual([['inq-1', ['transunion']], ['pi-1', ['experian']]]);
  });

  it('locks the draft of the engagement the screen shows, not the first that holds the item', async () => {
    const stored = [entry('inquiry', 'inq-1', 'experian')];
    const draftRow = (id: string, openedAt: string) => ({ id, cycleNumber: 1, itemSelection: JSON.stringify(stored), engagementId: `eng-${id}`, serviceType: 'credit_restoration', openedAt: new Date(openedAt) });
    const { selectPrimaryEngagement } = await import('@/lib/client-workspace/stage-steps');
    const drafts = [draftRow('cycle-a', '2026-01-01'), draftRow('cycle-b', '2026-06-01')];
    const shown = selectPrimaryEngagement(drafts.map((d) => ({ ...d, cycleId: d.id, id: d.engagementId })))!.cycleId;

    const forward = await remove(stored, { negative_item_id: 'inq-1' }, drafts);
    expect(forward.locked).toContain(shown);
    dbMock.select.mockReset();
    const reversed = await remove(stored, { negative_item_id: 'inq-1' }, [...drafts].reverse());
    expect(reversed.locked).toContain(shown);
  });

  it('keeps an entry\'s secondary-bureau id when a big-3 bureau is added to it', async () => {
    const { decideAddToRound } = await import('@/lib/next-round');
    const decision = decideAddToRound({
      item: { id: 'item-1', disposition: 'disputable', onTransunion: true, onExperian: true, onEquifax: false },
      bureaus: ['experian'], reasonCode: 'not_mine', reasonText: 'Not mine', evidenceDocumentIds: [],
      existingSelection: [{ ...entry('tradeline', 'item-1', 'transunion'), bureaus: ['transunion', 'lexisnexis'] as Array<'transunion'> }],
      openDisputes: [], actorUserId: 'staff-1', now: new Date(),
    });
    expect(decision.ok && decision.selection[0].bureaus).toEqual(['transunion', 'experian', 'lexisnexis']);
  });
});

describe('GET /api/workspace/results for every kind and agency', () => {
  it('counts and names them all', async () => {
    const rows = ALL_BUREAU_IDS.map((bureau, index) => {
      const itemKind = index < 3 ? ['personal_info', 'inquiry', 'tradeline'][index] : 'secondary_bureau';
      return {
        dispute: { id: `d-${index}`, clientId: 'client-1', bureau, round: 1, outcome: 'deleted', itemKind, itemId: bureau, creditorName: null, responseReceivedAt: new Date() },
        client: null, negativeItem: null,
      };
    });
    dbMock.select.mockImplementation(() => queryChain([]));
    selects(rows);
    const { GET } = await import('@/app/api/workspace/results/route');
    const body = await (await GET(new NextRequest('http://localhost/api/workspace/results?range=all'))).json();
    expect(Object.values(body.by_bureau)).toEqual(ALL_BUREAU_IDS.map(() => 1));
    expect(body.by_item_type).toEqual({ personal_info: 1, inquiry: 1, unknown: 1, secondary_bureau: SECONDARY_BUREAU_IDS.length });
    expect(body.recent_wins.slice(0, 4).map((win: { item_type: string; creditor_name: string }) => [win.item_type, win.creditor_name])).toEqual([
      ['personal_info', 'Personal Information'], ['inquiry', 'Unknown'], ['unknown', 'Unknown'], ['secondary_bureau', getSecondaryBureau(ALL_BUREAU_IDS[3])!.name],
    ]);
  });
});
