vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { clients, negativeItems } from '@/db/schema';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const buildPacketMock = vi.hoisted(() => vi.fn());
const loadDisputeChainMock = vi.hoisted(() => vi.fn());
const decideEscalationMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/letter-consumer-identity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-consumer-identity')>()),
  tryLoadLetterConsumerIdentity: vi.fn(async () => ({ ok: true, identity: { fullName: 'Jane Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zip: '12207' } })),
}));
vi.mock('@/lib/rate-limit-middleware', () => ({ rateLimited: () => (handler: unknown) => handler }));
vi.mock('@/lib/rate-limit', () => ({ sensitiveLimiter: {} }));
vi.mock('@/lib/dispute-escalation-decision', () => ({ loadDisputeChain: loadDisputeChainMock, decideEscalation: decideEscalationMock }));
vi.mock('@/lib/cfpb-packets/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cfpb-packets/store')>()),
  buildCfpbPacket: buildPacketMock,
}));

const BODY = {
  clientId: 'client-1',
  bureau: 'experian',
  targetRecipient: 'cfpb',
  priorDisputeId: 'cra-1',
  negativeItemId: 'item-1',
  reasonCodes: ['verification_required'],
};
const SENT = new Date('2026-01-01T00:00:00.000Z');

const ITEM = {
  id: 'item-1', clientId: 'client-1', creditReportId: 'r1', creditAccountId: null, creditorName: 'MIDLND', originalCreditor: null,
  itemType: 'collection', amount: 1200, dateReported: null, riskSeverity: 'medium', disposition: 'disputable',
};

function rowsFor(table: unknown): unknown[] {
  if (table === clients) return [{ id: 'client-1', userId: null, firstName: 'Jane', lastName: 'Client' }];
  if (table === negativeItems) return [ITEM];
  return [];
}

function post() {
  return new NextRequest('http://localhost/api/workspace/disputes/generate-letter', { method: 'POST', body: JSON.stringify(BODY) });
}

describe('POST /api/workspace/disputes/generate-letter (CFPB packet)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'admin-1', email: 'admin@example.com', role: 'super_admin' });
    dbMock.select.mockImplementation(() => ({ from: (table: unknown) => queryChain(rowsFor(table)) }));
    loadDisputeChainMock.mockResolvedValue([
      { id: 'cra-1', clientId: 'client-1', negativeItemId: 'item-1', targetRecipient: 'bureau', sentAt: SENT, responseReceivedAt: null },
    ]);
    decideEscalationMock.mockReturnValue({ kind: 'ready' });
  });

  it('refuses without clients:read', async () => {
    requireCapabilityMock.mockImplementation(async (capability: string) => (capability === 'clients:read' ? null : { id: 'admin-1' }));
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    const response = await POST(post());

    expect(response.status).toBe(403);
    expect(buildPacketMock).not.toHaveBeenCalled();
  }, 30000);

  it('answers 409 when the engagement is cancelled or the gate has not cleared', async () => {
    const { DisputeEngagementRefusedError } = await import('@/lib/dispute-draft-generator');
    buildPacketMock.mockRejectedValue(new DisputeEngagementRefusedError(
      NextResponse.json({ error: 'The service engagement is not active', code: 'ENGAGEMENT_NOT_ACTIVE' }, { status: 409 }),
    ));
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    const response = await POST(post());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'ENGAGEMENT_NOT_ACTIVE' });
  }, 30000);
});
