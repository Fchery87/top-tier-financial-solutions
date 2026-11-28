import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));

const row = (status: 'draft' | 'locked') => ({
  id: 't1', clientId: 'c1', serviceEngagementId: 'e1', sourceFeeScheduleId: 's1', sourceFeeScheduleVersion: 1,
  prices: JSON.stringify({ deletion: { other: 10000 } }), status, clientAgreementId: null,
});

import { describeTermsForAgreement } from '@/lib/client-fee-terms-store';

const PRICES = { deletion: { other: 10000 } };
const SNAPSHOT = describeTermsForAgreement(PRICES).text;

describe('client fee terms store', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
  });

  it('refuses to revise when the current row is a draft', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([row('draft')]));
    const { supersedeTerms } = await import('@/lib/client-fee-terms-store');
    await expect(supersedeTerms('e1', new Date())).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'NOT_LOCKED' });
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('supersedes locked terms and creates a draft copy', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([row('locked')]));
    const updateChain = queryChain(undefined);
    const insertChain = queryChain(undefined);
    dbMock.update.mockReturnValueOnce(updateChain);
    dbMock.insert.mockReturnValue(insertChain);
    const { supersedeTerms } = await import('@/lib/client-fee-terms-store');
    await expect(supersedeTerms('e1', new Date())).resolves.toMatchObject({ result: 'revised' });
    expect(updateChain.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'superseded' }));
    expect(insertChain.values.mock.calls[0][0]).toMatchObject({ status: 'draft', prices: row('locked').prices, serviceEngagementId: 'e1' });
  });

  it('refuses to edit locked terms', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([row('locked')]));
    const { updateDraftTerms } = await import('@/lib/client-fee-terms-store');
    await expect(updateDraftTerms({ engagementId: 'e1', prices: { deletion: { other: 1 } }, now: new Date() }))
      .resolves.toMatchObject({ result: 'rejected', code: 'LOCKED' });
  });

  it('attach returns locked prices without writing, links a draft, and returns null when none', async () => {
    const { attachTermsToAgreement } = await import('@/lib/client-fee-terms-store');
    const tx = dbMock as unknown as Parameters<typeof attachTermsToAgreement>[0];
    dbMock.select.mockReturnValueOnce(queryChain([row('locked')]));
    await expect(attachTermsToAgreement(tx, { engagementId: 'e1', agreementId: 'a1', now: new Date() })).resolves.toEqual({ deletion: { other: 10000 } });
    expect(dbMock.update).not.toHaveBeenCalled();

    const updateChain = queryChain(undefined);
    dbMock.update.mockReturnValueOnce(updateChain);
    dbMock.select.mockReturnValueOnce(queryChain([row('draft')]));
    await attachTermsToAgreement(tx, { engagementId: 'e1', agreementId: 'a1', now: new Date() });
    expect(updateChain.set).toHaveBeenCalledWith(expect.objectContaining({ clientAgreementId: 'a1' }));

    dbMock.select.mockReturnValueOnce(queryChain([]));
    await expect(attachTermsToAgreement(tx, { engagementId: 'e1', agreementId: 'a1', now: new Date() })).resolves.toBeNull();
  });

  it('unlinks a draft from its pending agreement when staff edit it', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ ...row('draft'), clientAgreementId: 'a1' }]));
    const updateChain = queryChain(undefined);
    dbMock.update.mockReturnValueOnce(updateChain);
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { updateDraftTerms } = await import('@/lib/client-fee-terms-store');
    await expect(updateDraftTerms({ engagementId: 'e1', prices: { deletion: { other: 12000 } }, now: new Date() }))
      .resolves.toEqual({ result: 'updated' });
    expect(updateChain.set).toHaveBeenCalledWith(expect.objectContaining({ clientAgreementId: null }));
  });

  describe('lockTermsForAgreement', () => {
    const agreement = (feeTermsSnapshot: string | null) => ({ id: 'a1', clientId: 'c1', feeTermsSnapshot });
    const run = async () => {
      const { lockTermsForAgreement } = await import('@/lib/client-fee-terms-store');
      return lockTermsForAgreement(dbMock as never, { agreementId: 'a1', now: new Date() });
    };

    it('does nothing for a flat-fee agreement', async () => {
      dbMock.select.mockReturnValueOnce(queryChain([agreement('Service package: X\nFee model: Flat fee')]));
      await expect(run()).resolves.toEqual({ result: 'not_item_terms' });
      expect(dbMock.update).not.toHaveBeenCalled();
    });

    it('locks the linked draft when its prices match the snapshot', async () => {
      dbMock.select
        .mockReturnValueOnce(queryChain([agreement(SNAPSHOT)]))
        .mockReturnValueOnce(queryChain([{ ...row('draft'), clientAgreementId: 'a1' }]));
      const updateChain = queryChain(undefined);
      dbMock.update.mockReturnValue(updateChain);
      dbMock.insert.mockReturnValue(queryChain(undefined));
      await expect(run()).resolves.toEqual({ result: 'locked' });
      expect(updateChain.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'locked' }));
    });

    it('rejects with FEE_TERMS_CHANGED when the draft no longer matches the snapshot', async () => {
      dbMock.select
        .mockReturnValueOnce(queryChain([agreement(SNAPSHOT)]))
        .mockReturnValueOnce(queryChain([{ ...row('draft'), prices: JSON.stringify({ deletion: { other: 99999 } }), clientAgreementId: 'a1' }]));
      await expect(run()).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'FEE_TERMS_CHANGED' });
      expect(dbMock.update).not.toHaveBeenCalled();
    });

    it('rejects with FEE_TERMS_NOT_LINKED when an item-terms agreement has no linked or locked terms', async () => {
      dbMock.select
        .mockReturnValueOnce(queryChain([agreement(SNAPSHOT)]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([]));
      await expect(run()).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'FEE_TERMS_NOT_LINKED' });
    });

    it('returns already_locked for a true re-sign: the locked row is linked to this same agreement', async () => {
      dbMock.select
        .mockReturnValueOnce(queryChain([agreement(SNAPSHOT)]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([{ ...row('locked'), clientAgreementId: 'a1' }]));
      await expect(run()).resolves.toEqual({ result: 'already_locked' });
    });

    it('refuses when only another engagement is locked at the same prices', async () => {
      // Engagement e1's draft was unlinked by an edit; engagement e2 is locked at identical prices.
      dbMock.select
        .mockReturnValueOnce(queryChain([agreement(SNAPSHOT)]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([{ ...row('locked'), id: 't2', serviceEngagementId: 'e2', clientAgreementId: 'other-agreement' }]));
      await expect(run()).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'FEE_TERMS_NOT_LINKED' });
      expect(dbMock.update).not.toHaveBeenCalled();
    });
  });
});
