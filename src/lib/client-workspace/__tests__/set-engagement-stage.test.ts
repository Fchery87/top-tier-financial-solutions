import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PgDialect } from 'drizzle-orm/pg-core';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ update: vi.fn(), select: vi.fn() }));
const hooksMock = vi.hoisted(() => ({ onStageChanged: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/client-requests/hooks', () => hooksMock);

import { setEngagementStage } from '@/lib/client-workspace/stages';

describe('setEngagementStage', () => {
  const now = new Date('2026-02-01T00:00:00.000Z');

  beforeEach(() => {
    dbMock.update.mockReset();
    dbMock.select.mockReset();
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

  it('with expectedFrom, only updates an engagement still in that stage', async () => {
    const where = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'e1' }]) });
    dbMock.update.mockReturnValueOnce({ set: vi.fn().mockReturnValue({ where }) });
    expect(await setEngagementStage({ engagementId: 'e1', stage: 'qualified', now, expectedFrom: 'lead' })).toEqual({ result: 'updated' });
    const rendered = new PgDialect().sqlToQuery(where.mock.calls[0][0] as never);
    expect(rendered.sql).toContain('"service_engagements"."lifecycle_stage" =');
    expect(rendered.params).toEqual(expect.arrayContaining(['e1', 'lead']));
  });

  it('reports stage_changed, with no write and no hook, when the engagement moved after the gate ran', async () => {
    dbMock.update.mockReturnValueOnce({ set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }) }) });
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'e1' }]));
    expect(await setEngagementStage({ engagementId: 'e1', stage: 'qualified', now, expectedFrom: 'lead' })).toEqual({ result: 'stage_changed' });
    expect(hooksMock.onStageChanged).not.toHaveBeenCalled();
  });

  it('still reports not_found, not stage_changed, when the engagement does not exist', async () => {
    dbMock.update.mockReturnValueOnce({ set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }) }) });
    dbMock.select.mockReturnValueOnce(queryChain([]));
    expect(await setEngagementStage({ engagementId: 'gone', stage: 'qualified', now, expectedFrom: 'lead' })).toEqual({ result: 'not_found' });
  });

  it('returns not_found and runs no hook when no engagement matches', async () => {
    const engagementSet = vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }) });
    dbMock.update.mockReturnValueOnce({ set: engagementSet });

    const result = await setEngagementStage({ engagementId: 'missing', stage: 'lead', now });

    expect(result).toEqual({ result: 'not_found' });
    expect(hooksMock.onStageChanged).not.toHaveBeenCalled();
  });
});
