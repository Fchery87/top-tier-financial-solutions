import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { formatCancellationDeadline } from '@/lib/client-agreements/business-days';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), transaction: vi.fn() }));
const lockMock = vi.hoisted(() => vi.fn());
const getSessionMock = vi.hoisted(() => vi.fn());
const requestHooksMock = vi.hoisted(() => ({ onAgreementSigned: vi.fn(), onAgreementExpired: vi.fn() }));
const portalClientMock = vi.hoisted(() => ({ findPortalClientId: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/portal/client', () => portalClientMock);
vi.mock('@/lib/client-requests/hooks', () => requestHooksMock);
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: getSessionMock } } }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers({ 'user-agent': 'vitest', 'x-forwarded-for': '198.51.100.1' })) }));
vi.mock('@/lib/client-fee-terms-store', () => ({ lockTermsForAgreement: lockMock }));
vi.mock('@/lib/client-display-identity', () => ({ decryptClientName: () => ({ fullName: 'Jo Client' }) }));

function postSign(body: Record<string, unknown>) {
  return import('@/app/api/portal/agreement/sign/route').then(({ POST }) =>
    POST(new NextRequest('http://localhost/api/portal/agreement/sign', {
      method: 'POST',
      body: JSON.stringify({
        agreementId: 'agr-1',
        signatureType: 'typed',
        signatureData: 'Jo Client',
        disclosureAcknowledgments: [{ id: 'disc-1', acknowledged: true }],
        ...body,
      }),
    })),
  );
}

describe('POST /api/portal/agreement/sign placeholder enforcement and completion', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    portalClientMock.findPortalClientId.mockResolvedValue('client-1');
    getSessionMock.mockResolvedValue({ user: { id: 'u1' } });
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
    lockMock.mockResolvedValue({ result: 'locked' });
  });

  it('refuses with 400 INITIALS_REQUIRED when stored content needs initials not supplied, writing nothing (not even disclosures)', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jo@example.com', firstName: 'Jo', lastName: 'Client' }]))
      .mockReturnValueOnce(queryChain([{
        id: 'agr-1',
        clientId: 'client-1',
        status: 'pending',
        content: '<p>{{initial_documents}} {{initial_cancel}} {{client_signature}}</p>',
        expiresAt: null,
      }]));

    const res = await postSign({ initials: { initial_documents: 'JC' } });
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.code).toBe('INITIALS_REQUIRED');
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('refuses a stale pending agreement containing an unknown placeholder with 409 AGREEMENT_INCOMPLETE and writes nothing', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jo@example.com', firstName: 'Jo', lastName: 'Client' }]))
      .mockReturnValueOnce(queryChain([{
        id: 'agr-1',
        clientId: 'client-1',
        status: 'pending',
        content: '<p>DOB: {{client_dob}}</p><p>{{client_signature}}</p>',
        expiresAt: null,
      }]));

    const res = await postSign({});
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe('AGREEMENT_INCOMPLETE');
    expect(body.error).toMatch(/team|new copy/i);
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('fills signature_date (Eastern) and cancellation_deadline in the signed content', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jo@example.com', firstName: 'Jo', lastName: 'Client' }]))
      .mockReturnValueOnce(queryChain([{
        id: 'agr-1',
        clientId: 'client-1',
        status: 'pending',
        content: '<p>{{client_signature}}</p><p>Date: {{signature_date}}</p><p>Deadline: {{cancellation_deadline}}</p>',
        expiresAt: null,
      }]))
      .mockReturnValueOnce(queryChain([]));
    const disclosureUpdate = queryChain(undefined);
    const signUpdate = queryChain([{ id: 'agr-1' }]);
    dbMock.update
      .mockReturnValueOnce(disclosureUpdate)
      .mockReturnValueOnce(signUpdate)
      .mockReturnValue(queryChain(undefined));
    dbMock.insert.mockReturnValue(queryChain(undefined));

    const res = await postSign({});
    expect(res.status).toBe(200);

    const saved = signUpdate.set.mock.calls[0][0] as { content: string; signedAt: Date; cancellationDeadline: Date };
    const easternDate = saved.signedAt.toLocaleDateString('en-US', { timeZone: 'America/New_York' });
    expect(saved.content).toContain(`Date: ${easternDate}`);
    expect(saved.content).toContain(`Deadline: ${formatCancellationDeadline(saved.cancellationDeadline)}`);
    expect(saved.content).not.toContain('{{');
  });

  it('never rewrites an already signed or cancelled agreement', async () => {
    for (const status of ['signed', 'cancelled'] as const) {
      vi.clearAllMocks();
      portalClientMock.findPortalClientId.mockResolvedValue('client-1');
      getSessionMock.mockResolvedValue({ user: { id: 'u1' } });
      dbMock.select
        .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jo@example.com', firstName: 'Jo', lastName: 'Client' }]))
        .mockReturnValueOnce(queryChain([{
          id: 'agr-1',
          clientId: 'client-1',
          status,
          content: '<p>Already finalized {{client_dob}}</p>',
          expiresAt: null,
        }]));

      const res = await postSign({});
      expect(res.status).toBe(400);
      expect(dbMock.update).not.toHaveBeenCalled();
      expect(dbMock.transaction).not.toHaveBeenCalled();
    }
  });
});
