// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { clients, disputes, negativeItems } from '@/db/schema';

// Both CFPB routes over the real packet store and PDF renderer; only the database, the gate and storage are stand-ins.
vi.mock('server-only', () => ({}));
const rows = vi.hoisted(() => ({ byTable: new Map<unknown, unknown[]>(), disputeReads: [] as unknown[][] }));
const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const auditRead = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'staff-1' })) }));
vi.mock('@/lib/rate-limit-middleware', () => ({ rateLimited: () => (handler: unknown) => handler }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: auditRead }));
vi.mock('@/lib/r2-storage', () => ({ getFileFromR2: vi.fn() }));
vi.mock('@/lib/letter-findings', async (importOriginal) => ({ ...(await importOriginal<object>()), collectItemFindings: async () => [] }));
vi.mock('@/lib/disputes/create-and-submit', async (importOriginal) => ({ ...(await importOriginal<object>()), assertSubmissionAllowed: vi.fn(async () => ({ engagementId: 'eng-1' })) }));

const previousKey = process.env.ENCRYPTION_KEY;
beforeAll(() => { process.env.ENCRYPTION_KEY = '07'.repeat(32); });
afterAll(() => {
  if (previousKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = previousKey;
});

const sent = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
const base = {
  clientId: 'client-1', serviceEngagementId: 'eng-1', negativeItemId: 'item-1', priorDisputeId: null, policyDecision: null, bureau: 'experian',
  sentAt: null, responseReceivedAt: null, trackingNumber: null, outcome: null, letterContent: null, createdAt: sent,
  responseDocumentId: null, responseDocumentUrl: null, submissionProofDocumentUrl: null, citedFindings: null,
};
const cra = { ...base, id: 'cra-1', escalationPath: 'bureau', status: 'sent', round: 1, sentAt: sent, trackingNumber: 'TRK-1' };
const complaint = { ...base, id: 'cfpb-1', escalationPath: 'cfpb', status: 'draft', round: 3, priorDisputeId: 'cra-1' };

/** The first disputes read is the dispute by id; the second is the item's history. */
function arrange(current: object, history: object[]) {
  rows.disputeReads = [[current], history];
}

beforeEach(async () => {
  vi.clearAllMocks();
  const { encrypt } = await import('@/lib/encryption');
  rows.byTable = new Map<unknown, unknown[]>([
    [clients, [{ firstName: encrypt('Jane'), lastName: encrypt('Client') }]],
    [negativeItems, [{ creditorName: encrypt('Midland Funding') }]],
  ]);
  dbMock.select.mockImplementation(() => ({ from: (table: unknown) => queryChain(table === disputes ? rows.disputeReads.shift() ?? [] : rows.byTable.get(table) ?? []) }));
});

const context = (id: string) => ({ params: Promise.resolve({ id }) });
const post = async (id: string) => (await import('@/app/api/workspace/disputes/[id]/cfpb-packet/route'))
  .POST(new NextRequest(`http://localhost/api/workspace/disputes/${id}/cfpb-packet`, { method: 'POST' }), context(id));
const pdf = async (id: string) => (await import('@/app/api/workspace/disputes/[id]/cfpb-packet/pdf/route'))
  .GET(new NextRequest(`http://localhost/api/workspace/disputes/${id}/cfpb-packet/pdf`), context(id));

describe('CFPB packet routes over the real store', () => {
  it('returns the packet with the decrypted names and audits every record read', async () => {
    arrange(complaint, [cra, complaint]);
    const response = await post('cfpb-1');
    expect(response.status).toBe(200);
    const { packet } = await response.json();
    expect(packet.narrative).toContain('Midland Funding');
    expect(packet.narrative).toContain('Jane Client');
    expect(packet.narrative).not.toContain('v3:');
    expect(auditRead.mock.calls.map(([, read]) => [read.kind, read.disputeId ?? read.clientId])).toEqual([
      ['client_record', 'client-1'], ['dispute_letter', 'cra-1'], ['dispute_letter', 'cfpb-1'],
    ]);
  });

  it('renders the evidence bundle as a PDF', async () => {
    arrange(complaint, [cra, complaint]);
    const response = await pdf('cfpb-1');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toContain('cfpb-complaint-cfpb-1.pdf');
    expect(Buffer.from(await response.arrayBuffer()).subarray(0, 5).toString('ascii')).toBe('%PDF-');
  }, 30000);

  it.each([
    ['is not routed to the CFPB', cra, [cra], 'CFPB_RECIPIENT_REQUIRED'],
    ['has no sent bureau dispute before it', complaint, [complaint], 'CFPB_NOT_ELIGIBLE'],
    ['follows a bureau dispute still inside its 45 days', complaint, [{ ...cra, sentAt: new Date() }, complaint], 'CFPB_NOT_ELIGIBLE'],
  ])('refuses with 409 and reads no client record when the dispute %s', async (_label, current, history, code) => {
    arrange(current, history);
    const response = await post(current.id);
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe(code);
    expect(auditRead).not.toHaveBeenCalled();
  });

  it('refuses when the client is archived or the item is gone', async () => {
    arrange(complaint, [cra, complaint]);
    rows.byTable.set(clients, []);
    const response = await post('cfpb-1');
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('CFPB_NOT_ELIGIBLE');
  });
});
