// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/workspace/disputes/[id]/packet/route';
import { GET as bundle } from '@/app/api/workspace/dispute-cycles/[id]/packets/route';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ authorize: vi.fn(), audit: vi.fn(), select: vi.fn(), gate: vi.fn(), read: vi.fn(), write: vi.fn() }));
vi.mock('@/lib/rate-limit', () => ({ getRateLimitKey: () => 'staff', sensitiveLimiter: { limit: async () => ({ success: true }) } }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: mocks.authorize }));
vi.mock('@/lib/capability-denial', () => ({ capabilityDeniedResponse: (response: Response) => response }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: mocks.audit }));
vi.mock('@/lib/r2-storage', () => ({ getFileFromR2: mocks.read }));
vi.mock('@/lib/disputes/create-and-submit', () => ({ assertSubmissionAllowed: mocks.gate, refuseUnlessGateCleared: vi.fn(), disputeRefusalResponse: (e: unknown) => e instanceof Response ? e : null }));
vi.mock('@/lib/engagement-active', () => ({ lockRestorationEngagementShared: vi.fn() }));
vi.mock('@/lib/disputes/history-lock', () => ({ lockClientDisputeHistory: vi.fn() }));
vi.mock('@/lib/dispute-evidence', () => ({ findAwaitingClientConfirmation: async () => false }));
vi.mock('@/lib/db-encryption', () => ({ decryptClientData: (x: unknown) => x, decryptDisputeData: (x: unknown) => x, decryptSnapshotItem: (x: unknown) => x, DECRYPTION_FAILED: 'failed' }));
vi.mock('@/db/client', () => {
  const db = { select: mocks.select, transaction: (fn: (tx: unknown) => unknown) => fn(db), update: () => ({ set: mocks.write }) };
  return { db };
});

const dispute = { id: 'a', clientId: 'c', serviceEngagementId: 'eng', bureau: 'experian', letterContent: 'Please investigate', status: 'draft' };
const docs = ['government_id','proof_of_address'].map(id => ({ id, documentType: id, clientId: 'c', fileName: `${id}.png`, fileUrl: `client-documents/c/${id}/file.png`, reviewStatus: 'accepted' }));
const ctx = { params: Promise.resolve({ id: 'a' }) };
const request = (query = '') => new NextRequest(`https://example.test/packet${query}`);
function rows(...results: unknown[][]) {
  for (const result of results) mocks.select.mockReturnValueOnce({ from: () => ({ where: () => Object.assign(Promise.resolve(result), { orderBy: () => result }) }) });
}
function enclosures(documents = docs) {
  rows([{ id: 'c', firstName: 'Pat', lastName: 'Doe', streetAddress: '123 St', city: 'Allen', state: 'TX', zipCode: '75013' }], documents, []);
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.authorize.mockResolvedValue({ id: 'staff' });
  mocks.gate.mockResolvedValue({ engagementId: 'eng' });
  mocks.read.mockResolvedValue(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  mocks.write.mockReturnValue({ where: () => ({ returning: () => [{ id: 'a' }] }) });
});
it('denies access before querying', async () => {
  mocks.authorize.mockResolvedValue(null);
  expect((await GET(request(), ctx)).status).toBe(403);
  expect(mocks.select).not.toHaveBeenCalled();
});
it('refuses unconfigured connectors before reading or writing', async () => {
  expect(await (await GET(request('?connector=lob'), ctx)).json()).toMatchObject({ code: 'CONNECTOR_NOT_CONFIGURED' });
  expect(mocks.select).not.toHaveBeenCalled();
  expect(mocks.write).not.toHaveBeenCalled();
});
it('lists missing accepted enclosures', async () => {
  rows([dispute]);
  enclosures([{ ...docs[0], reviewStatus: 'pending_review' }, { ...docs[1], clientId: 'other' }]);
  const response = await GET(request(), ctx);
  expect(response.status).toBe(409);
  expect((await response.json()).issues.map((i: { missing: string }) => i.missing)).toEqual(['government_id','proof_of_address']);
  expect(mocks.write).not.toHaveBeenCalled();
});
it('blocks final downloads when the gate refuses', async () => {
  rows([dispute]);
  mocks.gate.mockRejectedValue(Response.json({ code: 'COMPLIANCE_GATE_BLOCKED' }, { status: 409 }));
  expect((await GET(request(), ctx)).status).toBe(409);
  expect(mocks.read).not.toHaveBeenCalled();
});
it.each([true,false])('audits all protected reads and only records final packets (draft=%s)', async draft => {
  rows([dispute]);
  enclosures();
  if (draft) mocks.gate.mockRejectedValue(Response.json({ code: 'CANCELLATION_WINDOW_OPEN' }, { status: 409 }));
  else rows([dispute]); // reloaded under the lock
  const response = await GET(request(`?draft=${draft}`), ctx);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(mocks.audit.mock.calls.map(call => call[1].kind)).toEqual(['dispute_letter','client_record','client_document','client_document']);
  if (draft) expect(mocks.write).not.toHaveBeenCalled();
  else expect(mocks.write).toHaveBeenCalledWith(expect.objectContaining({ mailConnectorId: 'manual_pdf', deliveryStatus: 'ready_to_mail' }));
});
it('leaves a company letter out of a round and says so', async () => {
  rows([{ clientId: 'c', serviceEngagementId: 'eng' }], [dispute, { ...dispute, id: 'b', escalationPath: 'collector', disputeType: 'debt_validation' }]);
  enclosures();
  rows([dispute]); // reloaded under the lock
  const response = await bundle(request(), ctx);
  expect(response.status).toBe(200);
  expect(response.headers.get('x-company-letters-left-out')).toBe('1');
  expect(mocks.audit.mock.calls.filter(call => call[1].kind === 'dispute_letter').map(call => call[1].disputeId)).toEqual(['a']);
  expect(mocks.write).toHaveBeenCalledTimes(1);
});
it('explains a round of company letters only', async () => {
  rows([{ clientId: 'c', serviceEngagementId: 'eng' }], [{ ...dispute, escalationPath: 'creditor' }]);
  const response = await bundle(request(), ctx);
  expect(response.status).toBe(409);
  const { error } = await response.json();
  expect(error).toMatch(/creditor or collector/);
  // The dispute's own screen offers this same packet, so it is not where to send them.
  expect(error).toBe('These letters go to a creditor or collector, not a bureau. Copy the text of each letter and mail it to that company.');
  expect(mocks.write).not.toHaveBeenCalled();
});
it('rejects a corrupt round atomically with all affected disputes', async () => {
  rows([{ clientId: 'c', serviceEngagementId: 'eng' }], [dispute, { ...dispute, id: 'b' }]);
  enclosures([{ ...docs[0], fileName: 'corrupt.pdf' },docs[1]]);
  const response = await bundle(request(), ctx);
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ code: 'UNSUPPORTED_ENCLOSURE_FORMAT', issues: ['a','b'].map(dispute_id => ({ dispute_id, document_id: 'government_id', filename: 'corrupt.pdf' })) });
  expect(mocks.write).not.toHaveBeenCalled();
});

it('refuses a final packet download with 409 STALE_HISTORY_ANSWER before reading enclosures or writing when a draft history answer is stale', async () => {
  const staleSnapshot = JSON.stringify({
    version: 1,
    reasonCodes: ['wrong_balance'],
    items: [{ id: 'item-1', kind: 'tradeline', bureau: 'experian', bureauTemplateFacts: JSON.stringify({ earlierResult: 'verified' }) }],
  });
  rows([{ clientId: 'c', serviceEngagementId: 'eng' }], [dispute, { ...dispute, id: 'b', letterContextSnapshot: staleSnapshot }]);
  const response = await bundle(request(), ctx);
  expect(response.status).toBe(409);
  const body = await response.json();
  expect(body).toMatchObject({
    code: 'STALE_HISTORY_ANSWER',
    dispute_id: 'b',
    error: expect.stringMatching(/history this letter relies on has changed/i),
    issues: [{ dispute_id: 'b', code: 'STALE_HISTORY_ANSWER', message: expect.stringMatching(/history this letter relies on has changed/i) }],
  });
  expect(mocks.read).not.toHaveBeenCalled();
  expect(mocks.write).not.toHaveBeenCalled();
});

it('refuses an unreadable letter context snapshot on final packet download rather than treating it as no answers', async () => {
  rows([{ ...dispute, letterContextSnapshot: '{broken-json' }]);
  const response = await GET(request(), ctx);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    code: 'LETTER_OR_RECIPIENT_UNAVAILABLE',
    issues: [{ dispute_id: 'a', code: 'LETTER_OR_RECIPIENT_UNAVAILABLE' }],
  });
  expect(mocks.read).not.toHaveBeenCalled();
  expect(mocks.write).not.toHaveBeenCalled();
});

it('still allows watermarked draft downloads and already-sent packet downloads when snapshot has old history answers', async () => {
  const staleSnapshot = JSON.stringify({
    version: 1,
    reasonCodes: ['wrong_balance'],
    items: [{ id: 'item-1', kind: 'tradeline', bureau: 'experian', bureauTemplateFacts: JSON.stringify({ earlierResult: 'verified' }) }],
  });
  rows([{ ...dispute, letterContextSnapshot: staleSnapshot }]);
  enclosures();
  mocks.gate.mockRejectedValue(Response.json({ code: 'CANCELLATION_WINDOW_OPEN' }, { status: 409 }));
  expect((await GET(request('?draft=true'), ctx)).status).toBe(200);
  expect(mocks.write).not.toHaveBeenCalled();

  vi.clearAllMocks();
  mocks.authorize.mockResolvedValue({ id: 'staff' });
  mocks.gate.mockResolvedValue({ engagementId: 'eng' });
  mocks.read.mockResolvedValue(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  rows([{ ...dispute, status: 'sent', sentAt: new Date('2026-10-01T12:00:00.000Z'), letterContextSnapshot: staleSnapshot }]);
  enclosures();
  expect((await GET(request(), ctx)).status).toBe(200);
  expect(mocks.write).not.toHaveBeenCalled();
});

it.each([
  ['was sent', { status: 'sent', sentAt: new Date('2026-12-01T12:00:00.000Z') }],
  ['was edited', { letterContent: 'Another letter' }],
  ['was deleted', null],
])('refuses a repeat download when another letter in the packet %s while it was built', async (_label, change) => {
  const ready = { ...dispute, status: 'ready', deliveryStatus: 'ready_to_mail' };
  rows([{ clientId: 'c', serviceEngagementId: 'eng' }], [ready, { ...ready, id: 'b' }]);
  enclosures();
  rows(change ? [ready, { ...ready, id: 'b', ...change }] : [ready]);
  const response = await bundle(request(), ctx);
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: 'Dispute changed. Reload and retry.' });
  expect(mocks.write).not.toHaveBeenCalled();
});

it.each([
  ['a first download', {}],
  ['a repeat download of a letter already ready to mail', { status: 'ready', deliveryStatus: 'ready_to_mail' }],
])('re-checks history freshness inside the recordReady transaction: %s', async (_label, state) => {
  const validSnapshot = JSON.stringify({
    version: 1,
    reasonCodes: ['wrong_balance'],
    items: [{
      id: 'item-1',
      kind: 'tradeline',
      bureau: 'experian',
      creditorName: 'Alpha',
      bureauTemplateFacts: JSON.stringify({ earlierResult: { disputeId: 'd-comb-1', result: 'verified' } }),
    }],
  });
  const combinedSent = (id: string, date: string) => ({
    id,
    clientId: 'c',
    bureau: 'experian',
    negativeItemId: null,
    itemKind: 'tradeline',
    itemId: null,
    disputeType: 'standard',
    methodology: 'factual',
    escalationPath: 'bureau',
    policyDecision: null,
    sentAt: new Date(`${date}T12:00:00.000Z`),
    responseReceivedAt: new Date(`${date}T12:00:00.000Z`),
    responseDeadline: new Date(`${date}T12:00:00.000Z`),
    outcome: 'updated',
    trackingNumber: null,
    letterContextSnapshot: JSON.stringify({ items: [{ id: 'item-1', kind: 'tradeline' }, { id: 'item-2', kind: 'tradeline' }] }),
  });

  // 1) loadRound
  rows([{ ...dispute, ...state, letterContextSnapshot: validSnapshot }]);
  // 2) Pre-connector freshness check: d-comb-1 is still the latest combined dispute, outcomes = []
  rows([combinedSent('d-comb-1', '2026-10-01')], []);
  // 3) collect() enclosures
  enclosures();
  // 4) Inside recordReady's transaction the letter is unchanged, but a newer dispute d-comb-2 committed in between!
  rows([{ ...dispute, ...state, letterContextSnapshot: validSnapshot }], [combinedSent('d-comb-1', '2026-10-01'), combinedSent('d-comb-2', '2026-11-05')], []);

  const response = await GET(request(), ctx);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    code: 'STALE_HISTORY_ANSWER',
    dispute_id: 'a',
    issues: [{ dispute_id: 'a', code: 'STALE_HISTORY_ANSWER' }],
  });
  expect(mocks.write).not.toHaveBeenCalled();
});
