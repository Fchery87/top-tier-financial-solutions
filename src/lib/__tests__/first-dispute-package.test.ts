import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

vi.mock('@/db/client', () => ({ db: {} }));

const dialect = new PgDialect();
const occurredAt = new Date('2026-12-02T15:00:00.000Z');
const input = { engagementId: 'eng-1', clientId: 'client-1', disputeId: 'dispute-1', occurredAt, recordedById: 'staff-1', requireRestoration: true };

function makeTx(opts: { engagement?: Record<string, unknown> | null; existing?: unknown[] }) {
  const engagementRow = opts.engagement === null ? [] : [{ id: 'eng-1', status: 'active', client_id: 'client-1', service_type: 'credit_restoration', ...opts.engagement }];
  const insertChain = queryChain([{ id: 'event-new', eventType: 'first_dispute_package_submitted', serviceEngagementId: 'eng-1', occurredAt }]);
  return {
    execute: vi.fn(async () => ({ rows: engagementRow })),
    select: vi.fn(() => queryChain(opts.existing ?? [])),
    insert: vi.fn(() => insertChain),
    insertChain,
  };
}

beforeEach(() => vi.clearAllMocks());

describe('recordFirstDisputePackage', () => {
  it('locks the engagement row FOR UPDATE OF service_engagements with qualified columns, then inserts the event at the dispute sentAt', async () => {
    const { recordFirstDisputePackage } = await import('@/lib/disputes/first-dispute-package');
    const tx = makeTx({});
    const result = await recordFirstDisputePackage(tx as never, input);

    expect(result.kind).toBe('created');
    const lock = dialect.sqlToQuery((tx.execute.mock.calls[0] as unknown as [never])[0]);
    // NO KEY UPDATE: a plain FOR UPDATE would block the FOR KEY SHARE lock every foreign-key insert takes on the engagement.
    expect(lock.sql).toMatch(/FOR NO KEY UPDATE OF service_engagements/i);
    expect(lock.sql).not.toMatch(/FOR UPDATE/i);
    expect(lock.sql).toContain('service_engagements.status');
    expect(lock.sql).toContain('service_engagements.id');
    expect(lock.params).toEqual(['eng-1']);
    expect(tx.insertChain.values).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'client-1', serviceEngagementId: 'eng-1', eventType: 'first_dispute_package_submitted',
      sourceDisputeId: 'dispute-1', occurredAt, recordedById: 'staff-1',
    }));
    // The lock comes before the existence check and the insert.
    expect(tx.execute.mock.invocationCallOrder[0]).toBeLessThan(tx.select.mock.invocationCallOrder[0]);
    expect(tx.select.mock.invocationCallOrder[0]).toBeLessThan(tx.insert.mock.invocationCallOrder[0]);
  });

  it('is idempotent: an engagement that already has the event gets no second one', async () => {
    const { recordFirstDisputePackage } = await import('@/lib/disputes/first-dispute-package');
    const existing = { id: 'event-old', eventType: 'first_dispute_package_submitted', serviceEngagementId: 'eng-1' };
    const tx = makeTx({ existing: [existing] });
    const result = await recordFirstDisputePackage(tx as never, input);
    expect(result).toEqual({ kind: 'existing', event: existing });
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', null],
    ['closed', { status: 'closed' }],
    ['cancelled', { status: 'cancelled' }],
    ['another client\'s', { client_id: 'client-2' }],
    ['not credit restoration', { service_type: 'credit_audit' }],
  ])('refuses a %s engagement with 409 and records nothing', async (_name, engagement) => {
    const { recordFirstDisputePackage } = await import('@/lib/disputes/first-dispute-package');
    const tx = makeTx({ engagement });
    const result = await recordFirstDisputePackage(tx as never, input);
    expect(result.kind).toBe('refused');
    if (result.kind === 'refused') expect(result.response.status).toBe(409);
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it('allows a non-restoration engagement when the caller does not require restoration (manual record)', async () => {
    const { recordFirstDisputePackage } = await import('@/lib/disputes/first-dispute-package');
    const tx = makeTx({ engagement: { service_type: 'credit_audit' } });
    expect((await recordFirstDisputePackage(tx as never, { ...input, requireRestoration: false })).kind).toBe('created');
  });

  it('runs the afterLock check once the lock is held and before anything is read or inserted; a refusal stops the record', async () => {
    const { recordFirstDisputePackage } = await import('@/lib/disputes/first-dispute-package');
    const tx = makeTx({});
    const afterLock = vi.fn(async () => { expect(tx.select).not.toHaveBeenCalled(); });
    await recordFirstDisputePackage(tx as never, { ...input, afterLock });
    expect(afterLock).toHaveBeenCalledTimes(1);
    expect(tx.execute.mock.invocationCallOrder[0]).toBeLessThan(afterLock.mock.invocationCallOrder[0]);

    const tx2 = makeTx({});
    await expect(recordFirstDisputePackage(tx2 as never, { ...input, afterLock: async () => { throw new Error('gate changed'); } })).rejects.toThrow('gate changed');
    expect(tx2.insert).not.toHaveBeenCalled();
  });
});
