// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const authMock = vi.hoisted(() => ({ getSession: vi.fn() }));
const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/lib/auth', () => ({ auth: { api: authMock } }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));
vi.mock('@/lib/payments/config', () => ({ getPaymentsConfig: vi.fn(async () => ({ enabled: true, holdDays: 10, payeeName: 'Firm' })) }));
vi.mock('@/lib/payments/authorization-store', () => ({
  listMaskedAuthorizations: vi.fn(async () => []),
  createBankAuthorization: vi.fn(),
  revokeBankAuthorization: vi.fn(),
}));

import { isUserBanned } from '@/lib/user-ban';
import { getPortalSessionUser } from '@/lib/portal-session';
import { GET as getBankAuthorization } from '@/app/api/portal/bank-authorization/route';
import { GET as getAgreement } from '@/app/api/portal/agreement/route';
import { GET as getTasks } from '@/app/api/portal/tasks/route';

describe('portal access for banned users (DB ban check, not the cached session)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.getSession.mockResolvedValue({ user: { id: 'u1', email: 'c@example.com' } });
    dbMock.select.mockImplementation(() => queryChain([{ id: 'c1' }]));
  });

  it('getPortalSessionUser returns null for an actively banned user', async () => {
    vi.mocked(isUserBanned).mockResolvedValue(true);
    await expect(getPortalSessionUser()).resolves.toBeNull();
    expect(isUserBanned).toHaveBeenCalledWith('u1');
  });

  it('getPortalSessionUser returns the user once the ban has expired', async () => {
    vi.mocked(isUserBanned).mockResolvedValue(false);
    await expect(getPortalSessionUser()).resolves.toMatchObject({ id: 'u1' });
  });

  it('getPortalSessionUser does not read the ban without a session', async () => {
    authMock.getSession.mockResolvedValue(null);
    await expect(getPortalSessionUser()).resolves.toBeNull();
    expect(isUserBanned).not.toHaveBeenCalled();
  });

  it.each([
    ['bank-authorization', () => getBankAuthorization()],
    ['agreement', () => getAgreement(new Request('http://x/api/portal/agreement') as never)],
    ['tasks', () => getTasks()],
  ])('GET /api/portal/%s answers 401 for an actively banned user and reads nothing', async (_name, call) => {
    vi.mocked(isUserBanned).mockResolvedValue(true);
    const response = await call();
    expect(response.status).toBe(401);
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('GET /api/portal/bank-authorization works for a user whose ban has expired', async () => {
    vi.mocked(isUserBanned).mockResolvedValue(false);
    const response = await getBankAuthorization();
    expect(response.status).toBe(200);
  });
});
