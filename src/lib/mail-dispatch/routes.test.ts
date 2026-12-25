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
vi.mock('@/lib/dispute-evidence', () => ({ findAwaitingClientConfirmation: async () => false }));
vi.mock('@/lib/db-encryption', () => ({ decryptClientData: (x: unknown) => x, decryptDisputeData: (x: unknown) => x, DECRYPTION_FAILED: 'failed' }));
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
