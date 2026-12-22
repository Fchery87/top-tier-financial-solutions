import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { clients, disputes, negativeItems } from '@/db/schema';

vi.mock('server-only', () => ({}));

const rowsByTable = vi.hoisted(() => new Map<unknown, unknown[]>());
const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const assertSubmissionAllowedMock = vi.hoisted(() => vi.fn());
const recordSensitiveReadMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: recordSensitiveReadMock }));
vi.mock('@/lib/r2-storage', () => ({ getFileFromR2: vi.fn() }));
vi.mock('@/lib/letter-findings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-findings')>()),
  collectItemFindings: async () => [],
}));
vi.mock('@/lib/disputes/create-and-submit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/disputes/create-and-submit')>()),
  assertSubmissionAllowed: assertSubmissionAllowedMock,
}));

const SENT = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
const dispute = {
  id: 'cra-1', clientId: 'client-1', serviceEngagementId: 'eng-1', negativeItemId: 'item-1', priorDisputeId: null,
  escalationPath: 'bureau', policyDecision: null, status: 'sent', bureau: 'experian', round: 1, sentAt: SENT,
  responseReceivedAt: null, trackingNumber: 'TRK1', outcome: null, letterContent: null, createdAt: SENT,
  responseDocumentId: null, responseDocumentUrl: null, submissionProofDocumentUrl: null, citedFindings: null,
};
const AUDIT = { actorUserId: 'staff-1', route: '/test', requestId: 'req-1' };
const bundleMock = vi.hoisted(() => vi.fn());
vi.mock('./pdf', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./pdf')>()),
  renderCfpbEvidenceBundle: bundleMock,
}));

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '07'.repeat(32);
});

beforeEach(() => {
  vi.clearAllMocks();
  rowsByTable.clear();
  rowsByTable.set(disputes, [dispute]);
  rowsByTable.set(clients, [{ firstName: 'Jane', lastName: 'Client' }]);
  dbMock.select.mockImplementation(() => ({ from: (table: unknown) => queryChain(rowsByTable.get(table) ?? []) }));
  assertSubmissionAllowedMock.mockResolvedValue({ engagementId: 'eng-1' });
  bundleMock.mockResolvedValue(new Uint8Array());
});

describe('buildCfpbPacket', () => {
  it('names the item with its decrypted creditor name, never the stored ciphertext', async () => {
    const { encrypt } = await import('@/lib/encryption');
    const stored = encrypt('Midland Funding');
    expect(stored).not.toContain('Midland');
    rowsByTable.set(negativeItems, [{ creditorName: stored }]);
    const { buildCfpbPacket } = await import('./store');

    const { packet } = await buildCfpbPacket('cra-1', AUDIT, { allowCraPredecessor: true });

    expect(packet.narrative).toContain('Midland Funding');
    expect(packet.narrative).not.toContain(stored);
  });

  it('refuses an item whose creditor name cannot be decrypted instead of printing ciphertext', async () => {
    const { encrypt } = await import('@/lib/encryption');
    const stored = encrypt('Midland Funding') ?? '';
    rowsByTable.set(negativeItems, [{ creditorName: `${stored.slice(0, -4)}AAAA` }]);
    const { buildCfpbPacket } = await import('./store');

    await expect(buildCfpbPacket('cra-1', AUDIT, { allowCraPredecessor: true })).rejects.toMatchObject({ code: 'CFPB_NOT_ELIGIBLE' });
  });

  it('refuses when the submission gate refuses, before reading any client record', async () => {
    const { DisputeEngagementRefusedError } = await import('@/lib/dispute-draft-generator');
    const { cfpbRefusalResponse } = await import('./refusal');
    const { NextResponse } = await import('next/server');
    assertSubmissionAllowedMock.mockRejectedValue(new DisputeEngagementRefusedError(NextResponse.json({ code: 'ENGAGEMENT_NOT_ACTIVE' }, { status: 409 })));
    rowsByTable.set(negativeItems, [{ creditorName: 'Midland Funding' }]);
    const { buildCfpbPacket } = await import('./store');

    const error = await buildCfpbPacket('cra-1', AUDIT, { allowCraPredecessor: true }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DisputeEngagementRefusedError);
    expect(cfpbRefusalResponse(error)?.status).toBe(409);
    expect(assertSubmissionAllowedMock).toHaveBeenCalledWith({ clientId: 'client-1', serviceEngagementId: 'eng-1' });
    expect(recordSensitiveReadMock).not.toHaveBeenCalled();
  });

  it('refuses an unsupported enclosure format as a typed refusal', async () => {
    const { CfpbPacketRefusedError } = await import('./store');
    const { CfpbEnclosureFormatError } = await import('./pdf');
    const { cfpbRefusalResponse } = await import('./refusal');
    const refusal = cfpbRefusalResponse(new CfpbPacketRefusedError('UNSUPPORTED_ENCLOSURE_FORMAT', 'bad file', 'unsupported_enclosure_format'));

    expect(refusal?.status).toBe(422);
    expect(await refusal?.json()).toMatchObject({ code: 'UNSUPPORTED_ENCLOSURE_FORMAT' });
    expect(new CfpbEnclosureFormatError('doc', 'scan.gif').fileName).toBe('scan.gif');
  });
});

describe('the complaint’s earlier disputes', () => {
  const draft = { ...dispute, id: 'cra-2', status: 'draft', sentAt: null, trackingNumber: null, letterContent: 'Unsent draft letter' };
  const complaint = { ...dispute, id: 'cfpb-1', escalationPath: 'cfpb', status: 'draft', sentAt: null, trackingNumber: null, round: 3, letterContent: 'The complaint itself' };
  const sent = { ...dispute, letterContent: 'Sent bureau letter' };

  it('lists and counts only disputes that were sent, never the complaint being filed', async () => {
    // The first row read is the dispute being filed; the history read returns all of them.
    rowsByTable.set(disputes, [complaint, sent, draft]);
    rowsByTable.set(negativeItems, [{ creditorName: 'Midland Funding' }]);
    const { buildCfpbPacket } = await import('./store');

    const { packet } = await buildCfpbPacket('cfpb-1', AUDIT);

    expect(packet.narrative).toContain('I have included 1 earlier dispute record with');
    expect(packet.narrative).toContain('My earlier disputes:\n1. experian (round 1); sent ');
    expect(packet.narrative).not.toContain('\n2. ');
    expect(packet.narrative).toContain('What is still wrong:\nPlease see my earlier disputes, included with this complaint, for what I believe is wrong.');
    expect(packet.narrative).not.toMatch(/Objective Findings/i);
    // An unsent draft is no earlier dispute, so its letter is not enclosed either.
    expect(bundleMock.mock.calls[0][0].letters.map((letter: { disputeId: string }) => letter.disputeId).sort()).toEqual(['cfpb-1', 'cra-1']);
  });

  it('counts the sent bureau dispute a packet is prepared from', async () => {
    rowsByTable.set(disputes, [sent]);
    rowsByTable.set(negativeItems, [{ creditorName: 'Midland Funding' }]);
    const { buildCfpbPacket } = await import('./store');

    const { packet } = await buildCfpbPacket('cra-1', AUDIT, { allowCraPredecessor: true });

    expect(packet.narrative).toContain('I have included 1 earlier dispute record with');
  });
});
