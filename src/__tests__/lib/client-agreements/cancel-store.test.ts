// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ transaction: vi.fn(), select: vi.fn(), update: vi.fn(), insert: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));

describe('cancelAgreementByClient (store, mocked transaction)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
    dbMock.insert.mockReturnValue(queryChain(undefined));
  });

  it('marks the agreement cancelled, closes the linked engagement and records activity and a staff task', async () => {
    const now = new Date('2026-12-15T10:00:00.000Z');
    const agreementSelect = queryChain([{ id: 'agr-1', status: 'signed', cancellationDeadline: new Date('2026-12-18T10:00:00.000Z') }]);
    const engagementLock = queryChain([{ id: 'eng-1' }]);
    dbMock.select
      .mockReturnValueOnce(agreementSelect)
      .mockReturnValueOnce(queryChain([{ engagementId: 'eng-1' }]))
      .mockReturnValueOnce(engagementLock);
    const agreementUpdate = queryChain(undefined);
    const engagementUpdate = queryChain([{ id: 'eng-1' }]);
    dbMock.update.mockReturnValueOnce(agreementUpdate).mockReturnValueOnce(engagementUpdate);
    const { cancelAgreementByClient } = await import('@/lib/client-agreements/cancel-store');

    const result = await cancelAgreementByClient({ clientId: 'client-1', agreementId: 'agr-1', actorUserId: 'user-1', now });

    expect(result).toEqual({ result: 'cancelled', cancelledAt: now, closedEngagementIds: ['eng-1'] });
    expect(agreementSelect.for).toHaveBeenCalledWith('update');
    // Lock order: agreement, then the engagement rows (shared with billing's FOR SHARE), then the writes.
    expect(engagementLock.for).toHaveBeenCalledWith('no key update');
    expect(agreementSelect.for.mock.invocationCallOrder[0]).toBeLessThan(engagementLock.for.mock.invocationCallOrder[0]);
    expect(engagementLock.for.mock.invocationCallOrder[0]).toBeLessThan(dbMock.update.mock.invocationCallOrder[1]);
    expect(agreementUpdate.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled', cancelledAt: now }));
    expect(engagementUpdate.set).toHaveBeenCalledWith(expect.objectContaining({
      status: 'closed', lifecycleStage: 'closed', closedAt: now, closureReason: 'cancelled_by_client',
    }));
    // Activity log row, then the urgent staff task.
    expect(dbMock.insert).toHaveBeenCalledTimes(2);
  });

  it('writes nothing when the window has closed', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'agr-1', status: 'signed', cancellationDeadline: new Date('2026-12-10T00:00:00.000Z') }]));
    const { cancelAgreementByClient } = await import('@/lib/client-agreements/cancel-store');

    const result = await cancelAgreementByClient({ clientId: 'client-1', agreementId: 'agr-1', actorUserId: 'user-1', now: new Date('2026-12-15T10:00:00.000Z') });

    expect(result).toEqual({ result: 'refused', reason: 'window_closed' });
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it("reads another client's agreement as not found", async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    const { cancelAgreementByClient } = await import('@/lib/client-agreements/cancel-store');

    const result = await cancelAgreementByClient({ clientId: 'client-1', agreementId: 'agr-other', actorUserId: 'user-1', now: new Date() });

    expect(result).toEqual({ result: 'not_found' });
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  describe('legacy agreement (no linked fee terms) fallback', () => {
    const now = new Date('2026-12-15T10:00:00.000Z');
    const run = async (opts: { createdAt: Date | null; terms: unknown[] }) => {
      dbMock.select
        .mockReturnValueOnce(queryChain([{ id: 'agr-1', status: 'signed', signedAt: new Date('2026-12-14T10:00:00.000Z'), cancellationDeadline: new Date('2026-12-18T10:00:00.000Z') }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([{ id: 'eng-1' }]))
        .mockReturnValueOnce(queryChain([{ createdAt: opts.createdAt }]))
        .mockReturnValueOnce(queryChain(opts.terms));
      dbMock.select.mockReturnValue(queryChain([{ id: 'eng-1' }]));
      dbMock.update.mockReturnValue(queryChain([{ id: 'eng-1' }]));
      const { cancelAgreementByClient } = await import('@/lib/client-agreements/cancel-store');
      return cancelAgreementByClient({ clientId: 'client-1', agreementId: 'agr-1', actorUserId: 'user-1', now });
    };

    it('closes the sole active engagement it was signed for', async () => {
      const result = await run({ createdAt: new Date('2026-12-01T00:00:00.000Z'), terms: [] });
      expect(result).toMatchObject({ result: 'cancelled', closedEngagementIds: ['eng-1'] });
    });

    it('does not close an engagement created after the agreement was signed', async () => {
      const result = await run({ createdAt: new Date('2026-12-15T00:00:00.000Z'), terms: [] });
      expect(result).toMatchObject({ result: 'cancelled', closedEngagementIds: [] });
    });

    it('does not close an engagement that has its own fee terms', async () => {
      const result = await run({ createdAt: new Date('2026-12-01T00:00:00.000Z'), terms: [{ id: 'terms-1' }] });
      expect(result).toMatchObject({ result: 'cancelled', closedEngagementIds: [] });
    });
  });
});
