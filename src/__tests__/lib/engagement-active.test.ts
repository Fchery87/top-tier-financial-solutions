// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));

const rows = (result: unknown[]) => ({ from: () => ({ where: () => ({ limit: () => Promise.resolve(result) }) }) });

describe('engagementNotActiveResponse', () => {
  beforeEach(() => vi.resetAllMocks());

  it('lets an active engagement through, and a dispute with no engagement', async () => {
    const { engagementNotActiveResponse } = await import('@/lib/engagement-active');
    dbMock.select.mockReturnValueOnce(rows([{ status: 'active' }]));
    expect(await engagementNotActiveResponse('eng-1')).toBeNull();
    expect(await engagementNotActiveResponse(null)).toBeNull();
  });

  it.each(['closed', 'superseded'])('refuses a %s engagement with 409 ENGAGEMENT_NOT_ACTIVE', async (status) => {
    const { engagementNotActiveResponse } = await import('@/lib/engagement-active');
    dbMock.select.mockReturnValueOnce(rows([{ status }]));
    const response = await engagementNotActiveResponse('eng-1');
    expect(response?.status).toBe(409);
    expect(await response?.json()).toMatchObject({ code: 'ENGAGEMENT_NOT_ACTIVE' });
  });

  it('refuses an engagement that cannot be found', async () => {
    const { engagementNotActiveResponse } = await import('@/lib/engagement-active');
    dbMock.select.mockReturnValueOnce(rows([]));
    expect((await engagementNotActiveResponse('missing'))?.status).toBe(409);
  });
});
