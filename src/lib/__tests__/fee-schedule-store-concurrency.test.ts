import { beforeEach, describe, expect, it, vi } from 'vitest';

const transaction = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: { transaction } }));

import { activateSchedule, createDraftSchedule } from '@/lib/fee-schedule-store';

const pgError = (constraint: string) => Object.assign(new Error('dup'), { code: '23505', constraint });
const prices = { deletion: { other: 10000 } };
const now = new Date('2026-11-27T00:00:00Z');

describe('fee schedule store concurrency', () => {
  beforeEach(() => {
    transaction.mockReset();
  });

  it('retries a version collision and then succeeds', async () => {
    transaction
      .mockRejectedValueOnce(pgError('fee_schedules_version_unique'))
      .mockResolvedValueOnce({ result: 'created', id: 's-1', version: 3 });
    await expect(createDraftSchedule({ name: 'A', prices, actorUserId: 'u', now })).resolves.toEqual({
      result: 'created', id: 's-1', version: 3,
    });
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it('returns a typed rejection after three collisions', async () => {
    transaction.mockImplementation(async () => { throw pgError('fee_schedules_version_unique'); });
    const result = await createDraftSchedule({ name: 'A', prices, actorUserId: 'u', now });
    expect(result).toMatchObject({ result: 'rejected', status: 409, code: 'VERSION_CONFLICT' });
    expect(transaction).toHaveBeenCalledTimes(3);
  });

  it('rethrows unrelated errors', async () => {
    transaction.mockImplementation(async () => { throw new Error('boom'); });
    await expect(createDraftSchedule({ name: 'A', prices, actorUserId: 'u', now })).rejects.toThrow('boom');
  });

  it('maps a concurrent activation to ACTIVATION_CONFLICT', async () => {
    transaction.mockImplementation(async () => { throw { cause: pgError('fee_schedules_one_active') }; });
    await expect(activateSchedule({ id: 's-1', actorUserId: 'u', now })).resolves.toMatchObject({
      result: 'rejected', status: 409, code: 'ACTIVATION_CONFLICT',
    });
  });
});
