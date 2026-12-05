import { beforeEach, describe, expect, it, vi } from 'vitest';

const txMock = vi.hoisted(() => ({ update: vi.fn() }));
const dbMock = vi.hoisted(() => ({
  transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(txMock)),
}));

const hooksMock = vi.hoisted(() => ({ onStageChanged: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/client-requests/hooks', () => hooksMock);

import { setEngagementStage, stageGroupFor } from '@/lib/client-workspace/stages';

describe('setEngagementStage', () => {
  const now = new Date('2026-02-01T00:00:00.000Z');

  beforeEach(() => {
    txMock.update.mockReset();
    hooksMock.onStageChanged.mockReset();
  });

  it('updates the engagement and syncs clients.stage with the stage group', async () => {
    const engagementSet = vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ clientId: 'client-1' }]) }) });
    const clientWhere = vi.fn().mockResolvedValue(undefined);
    const clientSet = vi.fn().mockReturnValue({ where: clientWhere });
    txMock.update
      .mockReturnValueOnce({ set: engagementSet })
      .mockReturnValueOnce({ set: clientSet });

    const result = await setEngagementStage({ engagementId: 'e1', stage: 'cancellation_window', now });

    expect(result).toEqual({ result: 'updated' });
    expect(engagementSet).toHaveBeenCalledWith({ lifecycleStage: 'cancellation_window', updatedAt: now });
    expect(clientSet).toHaveBeenCalledWith({ stage: stageGroupFor('cancellation_window'), updatedAt: now });
    expect(clientSet).toHaveBeenCalledWith(expect.objectContaining({ stage: 'agreement' }));
    expect(clientWhere).toHaveBeenCalledTimes(1);
    expect(hooksMock.onStageChanged).toHaveBeenCalledWith('e1', 'cancellation_window', now);
  });

  it('returns not_found and leaves the client untouched when no engagement matches', async () => {
    const engagementSet = vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }) });
    txMock.update.mockReturnValueOnce({ set: engagementSet });

    const result = await setEngagementStage({ engagementId: 'missing', stage: 'lead', now });

    expect(result).toEqual({ result: 'not_found' });
    expect(txMock.update).toHaveBeenCalledTimes(1);
    expect(hooksMock.onStageChanged).not.toHaveBeenCalled();
  });
});
