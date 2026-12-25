import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { encryptDisputeData, encryptNegativeItemData } from '@/lib/db-encryption';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: vi.fn() }));

const disputeRow = (creditorName: string | null) => ({
  id: 'dispute-1', clientId: 'client-1', negativeItemId: 'item-1', bureau: 'experian', status: 'draft',
  letterContent: null, creditorName, accountNumber: '****1234',
});

describe('GET /api/workspace/disputes/[id] creditor names', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
  });

  async function get(dispute: Record<string, unknown>, item: Record<string, unknown>) {
    dbMock.select
      .mockReturnValueOnce(queryChain([dispute]))
      .mockReturnValueOnce(queryChain([{ id: 'client-1', firstName: 'Jane', lastName: 'Client' }]))
      .mockReturnValueOnce(queryChain([item]));
    const { GET } = await import('@/app/api/workspace/disputes/[id]/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/disputes/dispute-1'), { params: Promise.resolve({ id: 'dispute-1' }) });
    expect(response.status).toBe(200);
    return response.json();
  }

  it('returns the decrypted creditor name for the dispute and the linked item, never ciphertext', async () => {
    const encryptedDispute = encryptDisputeData({ creditorName: 'Midland Funding' }).creditorName as string;
    const item = encryptNegativeItemData({ id: 'item-1', creditorName: 'Example Bank', itemType: 'collection' });
    expect(encryptedDispute).not.toBe('Midland Funding');
    expect(item.creditorName).not.toBe('Example Bank');

    const body = await get(disputeRow(encryptedDispute), item);
    expect(body.dispute.creditor_name).toBe('Midland Funding');
    expect(body.negative_item.creditor_name).toBe('Example Bank');
  });

  it('returns the rest of the dispute when its letter cannot be read', async () => {
    const unreadable = `v3:retired_key:${'c'.repeat(24)}:${'d'.repeat(32)}:${'e'.repeat(32)}`;
    const item = encryptNegativeItemData({ id: 'item-1', creditorName: 'Example Bank', itemType: 'collection' });
    const body = await get({ ...disputeRow(null), letterContent: unreadable }, item);
    expect(body.dispute).toMatchObject({ id: 'dispute-1', bureau: 'experian', letter_content: null, letter_content_unreadable: true });
    expect(JSON.stringify(body)).not.toContain(unreadable);
  });

  it('falls back to the decrypted item name when the dispute stores none', async () => {
    const item = encryptNegativeItemData({ id: 'item-1', creditorName: 'Example Bank', itemType: 'collection' });
    const body = await get(disputeRow(null), item);
    expect(body.dispute.creditor_name).toBe('Example Bank');
  });
});
