// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));

const rows = (result: unknown[]) => ({ from: () => ({ where: () => ({ limit: () => Promise.resolve(result) }) }) });

describe('engagementNotActiveResponse', () => {
  beforeEach(() => vi.resetAllMocks());
  const own = { clientId: 'client-1' };

  it("lets the client's own active engagement through", async () => {
    const { engagementNotActiveResponse } = await import('@/lib/engagement-active');
    dbMock.select.mockReturnValueOnce(rows([{ status: 'active', clientId: 'client-1' }]));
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
    dbMock.select.mockReturnValueOnce(rows([{ status: 'active', clientId: 'client-1' }]));
    expect(await resolveSubmissionEngagement('eng-1', 'client-1')).toEqual({ engagementId: 'eng-1', response: null });
    dbMock.select.mockReturnValueOnce(rows([{ status: 'closed', clientId: 'client-1' }]));
    const refused = await resolveSubmissionEngagement('eng-1', 'client-1');
    expect(refused.response?.status).toBe(409);
  });

  it('uses the sole active engagement when none is set, after the ownership and active checks', async () => {
    const { resolveSubmissionEngagement } = await import('@/lib/engagement-active');
    dbMock.select.mockReturnValueOnce(list([{ id: 'eng-9' }])).mockReturnValueOnce(rows([{ status: 'active', clientId: 'client-1' }]));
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
