import { beforeEach, describe, expect, it, vi } from 'vitest';

const dbMock = vi.hoisted(() => ({ update: vi.fn() }));
const hooksMock = vi.hoisted(() => ({ onStageChanged: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/client-requests/hooks', () => hooksMock);

import { setEngagementStage } from '@/lib/client-workspace/stages';

describe('setEngagementStage', () => {
  const now = new Date('2026-02-01T00:00:00.000Z');

  beforeEach(() => {
    dbMock.update.mockReset();
    hooksMock.onStageChanged.mockReset();
  });

  it('writes only service_engagements.lifecycle_stage (clients.stage is retired) and runs the stage hook', async () => {
    const engagementSet = vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'e1' }]) }) });
    dbMock.update.mockReturnValueOnce({ set: engagementSet });

    const result = await setEngagementStage({ engagementId: 'e1', stage: 'cancellation_window', now });

    expect(result).toEqual({ result: 'updated' });
    expect(engagementSet).toHaveBeenCalledWith({ lifecycleStage: 'cancellation_window', updatedAt: now });
    expect(dbMock.update).toHaveBeenCalledTimes(1);
    expect(hooksMock.onStageChanged).toHaveBeenCalledWith('e1', 'cancellation_window', now);
  });

  it('returns not_found and runs no hook when no engagement matches', async () => {
    const engagementSet = vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }) });
    dbMock.update.mockReturnValueOnce({ set: engagementSet });

    const result = await setEngagementStage({ engagementId: 'missing', stage: 'lead', now });

    expect(result).toEqual({ result: 'not_found' });
    expect(hooksMock.onStageChanged).not.toHaveBeenCalled();
  });
});
