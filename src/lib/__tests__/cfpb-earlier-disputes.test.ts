import { describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { clients, disputes, negativeItems } from '@/db/schema';

const rows = vi.hoisted(() => new Map<unknown, unknown[]>());
vi.mock('server-only', () => ({}));
vi.mock('@/db/client', () => ({ db: { select: () => ({ from: (table: unknown) => queryChain(rows.get(table) ?? []) }) } }));
vi.mock('@/lib/disputes/create-and-submit', () => ({ assertSubmissionAllowed: async () => {} }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: async () => {} }));
vi.mock('@/lib/dispute-escalation-decision', () => ({ decideEscalation: () => ({ kind: 'ready' }) }));
vi.mock('@/lib/letter-findings', () => ({ collectItemFindings: async () => [], isCitable: () => true }));
vi.mock('@/lib/cfpb-packets/pdf', () => ({ CfpbEnclosureFormatError: class extends Error {}, renderCfpbEvidenceBundle: async () => new Uint8Array() }));

const row = (id: string, escalationPath: string) => ({
  id, clientId: 'client-1', negativeItemId: 'item-1', bureau: 'experian', round: 1, escalationPath, status: 'sent',
  sentAt: new Date('2026-03-01T12:00:00.000Z'), responseReceivedAt: null, letterContent: null,
});

describe('a CFPB complaint’s earlier disputes', () => {
  it('lists and counts no complaint, neither the one being filed nor an earlier one', async () => {
    // The first select is the dispute being filed; the chain reads the same table.
    rows.set(disputes, [row('filed', 'cfpb'), row('earlier-complaint', 'cfpb'), row('to-bureau', 'bureau')]);
    rows.set(clients, [{ firstName: 'Jane', lastName: 'Sample' }]);
    rows.set(negativeItems, [{ creditorName: 'Alpha Lending' }]);
    const { buildCfpbPacket } = await import('@/lib/cfpb-packets/store');

    const { packet } = await buildCfpbPacket('filed', { actorUserId: 'a', route: 'r', requestId: 'q' });

    expect(packet.timeline.map(entry => entry.dispute_id)).toEqual(['to-bureau']);
  });
});
