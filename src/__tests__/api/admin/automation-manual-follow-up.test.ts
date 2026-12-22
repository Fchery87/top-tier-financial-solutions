import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const getSettingMock = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: { select: () => ({ from: () => queryChain([{ count: 0 }].slice(0, 1)) }) } }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn().mockResolvedValue({ id: 'admin-1' }) }));
vi.mock('@/lib/settings-service', () => ({ getSetting: getSettingMock }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));

async function followUp() {
  const { GET } = await import('@/app/api/workspace/automation/route');
  const response = await GET(new NextRequest('http://localhost/api/workspace/automation'));
  expect(response.status).toBe(200);
  return (await response.json()).disputeEscalations.manualFollowUp;
}

describe('GET /api/workspace/automation manual follow-up', () => {
  beforeEach(() => getSettingMock.mockReset());

  it('returns ids and reasons only from the last live run', async () => {
    getSettingMock.mockResolvedValue({
      dryRun: false,
      skipReasons: [
        { dispute_id: 'd-1', reason: 'letter_identity_incomplete', missing: ['zip'] },
        { dispute_id: 'd-2', reason: 'manual_follow_up', item_kind: 'inquiry', creditor_name: 'Jane Client' },
        { dispute_id: 'd-3', reason: 'no_longer_eligible' },
        { dispute_id: 'd-4', reason: 'something else' },
        null,
      ],
    });
    expect(await followUp()).toEqual({
      total: 2,
      items: [
        { dispute_id: 'd-1', reason: 'letter_identity_incomplete' },
        { dispute_id: 'd-2', reason: 'manual_follow_up', item_kind: 'inquiry' },
      ],
    });
  });

  it('caps the list and keeps the total', async () => {
    getSettingMock.mockResolvedValue({ dryRun: false, skipReasons: Array.from({ length: 30 }, (_, i) => ({ dispute_id: `d-${i}`, reason: 'error' })) });
    const result = await followUp();
    expect(result.total).toBe(30);
    expect(result.items).toHaveLength(25);
  });

  it.each([[null], [{ dryRun: true, skipReasons: [{ dispute_id: 'd-1', reason: 'error' }] }], [{ dryRun: false }]])(
    'is empty without a live run record with reasons (%j)',
    async (record) => {
      getSettingMock.mockResolvedValue(record);
      expect(await followUp()).toEqual({ total: 0, items: [] });
    },
  );
});
