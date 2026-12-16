// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('drizzle-orm')>()),
  eq: (column: unknown, value: unknown) => ({ op: 'eq', column, value }),
  and: (...parts: unknown[]) => ({ op: 'and', parts }),
}));

const rows = (result: unknown[]) => ({ from: () => ({ where: () => ({ limit: () => Promise.resolve(result) }) }) });

describe('engagementNotActiveResponse', () => {
  beforeEach(() => vi.resetAllMocks());
  const own = { clientId: 'client-1' };

  it("lets the client's own active engagement through", async () => {
    const { engagementNotActiveResponse } = await import('@/lib/engagement-active');
    dbMock.select.mockReturnValueOnce(rows([{ status: 'active', clientId: 'client-1', serviceType: 'credit_restoration' }]));
    expect(await engagementNotActiveResponse('eng-1', own)).toBeNull();
  });

  it('refuses another client\'s active engagement with 409 ENGAGEMENT_NOT_ACTIVE', async () => {
    const { engagementNotActiveResponse } = await import('@/lib/engagement-active');
    dbMock.select.mockReturnValueOnce(rows([{ status: 'active', clientId: 'client-b' }]));
    const response = await engagementNotActiveResponse('eng-b', own);
    expect(response?.status).toBe(409);
    expect(await response?.json()).toMatchObject({ code: 'ENGAGEMENT_NOT_ACTIVE' });
  });

  it('allows a missing engagement only when it is not required', async () => {
    const { engagementNotActiveResponse } = await import('@/lib/engagement-active');
    expect(await engagementNotActiveResponse(null, own)).toBeNull();
    const response = await engagementNotActiveResponse(null, { ...own, requireEngagement: true });
    expect(response?.status).toBe(409);
    expect(await response?.json()).toMatchObject({ code: 'ENGAGEMENT_REQUIRED' });
    expect((await engagementNotActiveResponse(undefined, { ...own, requireEngagement: true }))?.status).toBe(409);
  });

  it.each(['closed', 'superseded'])('refuses a %s engagement with 409 ENGAGEMENT_NOT_ACTIVE', async (status) => {
    const { engagementNotActiveResponse } = await import('@/lib/engagement-active');
    dbMock.select.mockReturnValueOnce(rows([{ status, clientId: 'client-1' }]));
    const response = await engagementNotActiveResponse('eng-1', own);
    expect(response?.status).toBe(409);
    expect(await response?.json()).toMatchObject({ code: 'ENGAGEMENT_NOT_ACTIVE' });
  });

  it('refuses an engagement that cannot be found', async () => {
    const { engagementNotActiveResponse } = await import('@/lib/engagement-active');
    dbMock.select.mockReturnValueOnce(rows([]));
    expect((await engagementNotActiveResponse('missing', own))?.status).toBe(409);
  });
});

describe('resolveSubmissionEngagement', () => {
  beforeEach(() => vi.resetAllMocks());
  const list = (result: unknown[]) => ({ from: () => ({ where: () => Promise.resolve(result) }) });

  it('checks an explicit engagement exactly like engagementNotActiveResponse', async () => {
    const { resolveSubmissionEngagement } = await import('@/lib/engagement-active');
    dbMock.select.mockReturnValueOnce(rows([{ status: 'active', clientId: 'client-1', serviceType: 'credit_restoration' }]));
    expect(await resolveSubmissionEngagement('eng-1', 'client-1')).toEqual({ engagementId: 'eng-1', response: null });
    dbMock.select.mockReturnValueOnce(rows([{ status: 'closed', clientId: 'client-1' }]));
    const refused = await resolveSubmissionEngagement('eng-1', 'client-1');
    expect(refused.response?.status).toBe(409);
  });

  it('uses the sole active engagement when none is set, after the ownership and active checks', async () => {
    const { resolveSubmissionEngagement } = await import('@/lib/engagement-active');
    dbMock.select.mockReturnValueOnce(list([{ id: 'eng-9' }])).mockReturnValueOnce(rows([{ status: 'active', clientId: 'client-1', serviceType: 'credit_restoration' }]));
    expect(await resolveSubmissionEngagement(null, 'client-1')).toEqual({ engagementId: 'eng-9', response: null });
  });

  it('refuses ENGAGEMENT_NOT_ACTIVE with no active engagement and ENGAGEMENT_REQUIRED with several', async () => {
    const { resolveSubmissionEngagement } = await import('@/lib/engagement-active');
    dbMock.select.mockReturnValueOnce(list([]));
    const none = await resolveSubmissionEngagement(null, 'client-1');
    expect(none.response?.status).toBe(409);
    expect(await none.response?.json()).toMatchObject({ code: 'ENGAGEMENT_NOT_ACTIVE' });
    dbMock.select.mockReturnValueOnce(list([{ id: 'a' }, { id: 'b' }]));
    const several = await resolveSubmissionEngagement(undefined, 'client-1');
    expect(several.response?.status).toBe(409);
    expect(await several.response?.json()).toMatchObject({ code: 'ENGAGEMENT_REQUIRED' });
  });
});

describe('dispute engagements are credit restoration only (N1)', () => {
  beforeEach(() => vi.resetAllMocks());
  const list = (result: unknown[]) => ({ from: () => ({ where: () => Promise.resolve(result) }) });

  it('the default-engagement query filters on active AND credit_restoration', async () => {
    const { activeRestorationEngagementIds } = await import('@/lib/engagement-active');
    const where = vi.fn(() => Promise.resolve([{ id: 'eng-r' }]));
    dbMock.select.mockReturnValueOnce({ from: () => ({ where }) });
    expect(await activeRestorationEngagementIds(dbMock as never, 'client-1')).toEqual(['eng-r']);
    const clause = (where.mock.calls[0] as unknown as [{ parts: Array<{ value: unknown }> }])[0];
    expect(clause.parts.map((part) => part.value)).toEqual(['client-1', 'active', 'credit_restoration']);
  });

  it('refuses an unbound dispute with ENGAGEMENT_NOT_ACTIVE when only a credit audit is active (restoration cancelled)', async () => {
    const { resolveSubmissionEngagement } = await import('@/lib/engagement-active');
    // The restoration-only query finds nothing: the surviving credit audit is never offered as a candidate.
    dbMock.select.mockReturnValueOnce(list([]));
    const result = await resolveSubmissionEngagement(null, 'client-1');
    expect(result.engagementId).toBeNull();
    expect(result.response?.status).toBe(409);
    expect(await result.response?.json()).toMatchObject({ code: 'ENGAGEMENT_NOT_ACTIVE' });
  });

  it('refuses an explicit credit audit engagement with ENGAGEMENT_WRONG_SERVICE', async () => {
    const { resolveSubmissionEngagement } = await import('@/lib/engagement-active');
    dbMock.select.mockReturnValueOnce(rows([{ status: 'active', clientId: 'client-1', serviceType: 'credit_audit' }]));
    const result = await resolveSubmissionEngagement('eng-audit', 'client-1');
    expect(result.engagementId).toBeNull();
    expect(result.response?.status).toBe(409);
    expect(await result.response?.json()).toMatchObject({ code: 'ENGAGEMENT_WRONG_SERVICE' });
  });

  it('binds and allows an active restoration engagement', async () => {
    const { resolveSubmissionEngagement } = await import('@/lib/engagement-active');
    dbMock.select.mockReturnValueOnce(list([{ id: 'eng-r' }])).mockReturnValueOnce(rows([{ status: 'active', clientId: 'client-1', serviceType: 'credit_restoration' }]));
    expect(await resolveSubmissionEngagement(null, 'client-1')).toEqual({ engagementId: 'eng-r', response: null });
  });

  it('engagementWrongServiceResponse refuses only the client\'s own non-restoration engagement', async () => {
    const { engagementWrongServiceResponse } = await import('@/lib/engagement-active');
    dbMock.select.mockReturnValueOnce(rows([{ clientId: 'client-1', serviceType: 'credit_audit' }]));
    expect((await engagementWrongServiceResponse('eng-a', 'client-1'))?.status).toBe(409);
    dbMock.select.mockReturnValueOnce(rows([{ clientId: 'client-1', serviceType: 'credit_restoration' }]));
    expect(await engagementWrongServiceResponse('eng-r', 'client-1')).toBeNull();
  });

  it('engagementWrongServiceResponse refuses a missing engagement (409) and another client\'s engagement (404) instead of binding it', async () => {
    const { engagementWrongServiceResponse } = await import('@/lib/engagement-active');
    dbMock.select.mockReturnValueOnce(rows([]));
    const missing = await engagementWrongServiceResponse('eng-none', 'client-1');
    expect(missing?.status).toBe(409);
    expect(await missing?.json()).toMatchObject({ code: 'ENGAGEMENT_NOT_ACTIVE' });
    dbMock.select.mockReturnValueOnce(rows([{ clientId: 'client-2', serviceType: 'credit_restoration' }]));
    expect((await engagementWrongServiceResponse('eng-other', 'client-1'))?.status).toBe(404);
  });
});

describe('lockRestorationEngagementShared', () => {
  beforeEach(() => vi.resetAllMocks());
  const lockChain = (result: unknown[]) => {
    const forFn = vi.fn(() => Promise.resolve(result));
    return { chain: { from: () => ({ where: () => ({ limit: () => ({ for: forFn }) }) }) }, forFn };
  };

  it('locks the engagement row FOR SHARE and passes for the client\'s active restoration engagement', async () => {
    const { lockRestorationEngagementShared } = await import('@/lib/engagement-active');
    const { chain, forFn } = lockChain([{ status: 'active', clientId: 'client-1', serviceType: 'credit_restoration' }]);
    const tx = { select: vi.fn(() => chain) };
    expect(await lockRestorationEngagementShared(tx as never, 'eng-r', 'client-1')).toBeNull();
    expect(forFn).toHaveBeenCalledWith('share');
  });

  it.each([
    ['closed (cancelled after the pre-check)', { status: 'closed', clientId: 'client-1', serviceType: 'credit_restoration' }, 'ENGAGEMENT_NOT_ACTIVE'],
    ["another client's", { status: 'active', clientId: 'client-b', serviceType: 'credit_restoration' }, 'ENGAGEMENT_NOT_ACTIVE'],
    ['a credit audit', { status: 'active', clientId: 'client-1', serviceType: 'credit_audit' }, 'ENGAGEMENT_WRONG_SERVICE'],
  ])('refuses %s', async (_label, row, code) => {
    const { lockRestorationEngagementShared } = await import('@/lib/engagement-active');
    const tx = { select: vi.fn(() => lockChain([row]).chain) };
    const response = await lockRestorationEngagementShared(tx as never, 'eng-1', 'client-1');
    expect(response?.status).toBe(409);
    expect(await response?.json()).toMatchObject({ code });
  });

  it('refuses a missing engagement', async () => {
    const { lockRestorationEngagementShared } = await import('@/lib/engagement-active');
    const tx = { select: vi.fn(() => lockChain([]).chain) };
    expect((await lockRestorationEngagementShared(tx as never, 'eng-x', 'client-1'))?.status).toBe(409);
  });
});
