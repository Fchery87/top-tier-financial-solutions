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
