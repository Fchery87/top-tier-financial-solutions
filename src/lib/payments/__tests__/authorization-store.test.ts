import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), transaction: vi.fn() }));
const encMock = vi.hoisted(() => ({ encrypt: vi.fn((value: string) => `enc(${value})`) }));
const configMock = vi.hoisted(() => ({ getPaymentsConfig: vi.fn() }));
const noticeMock = vi.hoisted(() => ({ notifyAuthorizationReceived: vi.fn(), notifyAuthorizationRevoked: vi.fn() }));
vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('drizzle-orm')>()),
  eq: (column: unknown, value: unknown) => ({ op: 'eq', column, value }),
  inArray: (column: unknown, values: unknown) => ({ op: 'inArray', column, values }),
  and: (...parts: unknown[]) => ({ op: 'and', parts }),
}));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/encryption', () => encMock);
vi.mock('@/lib/payments/config', () => configMock);
vi.mock('@/lib/payments/notices', () => noticeMock);
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));

import { AUTHORIZATION_VERSION } from '@/lib/payments/authorization-text';
import { createBankAuthorization, revokeBankAuthorization } from '@/lib/payments/authorization-store';

const NOW = new Date('2027-03-01T00:00:00.000Z');
const base = {
  clientId: 'c1', engagementId: 'e1', routingNumber: '021000021', accountNumber: '123456789',
  accountType: 'checking' as const, signerName: 'Pat Client', authorizationVersion: AUTHORIZATION_VERSION,
  ipAddress: '1.2.3.4', userAgent: 'test', now: NOW,
};

/**
 * Updates answer in order: 1 = the authorization update (supersede or revoke), 2 = the pending attempts it fails.
 * `attemptRows` defaults to none.
 */
function recordingTx(updateRows: unknown[] = [{ id: 'old' }], attemptRows: unknown[] = []) {
  const inserts: Array<Record<string, unknown>> = [];
  const sets: Array<Record<string, unknown>> = [];
  const results = [updateRows, attemptRows];
  const tx = {
    update: vi.fn(() => {
      const chain = queryChain(results.shift() ?? []);
      chain.set.mockImplementation((values: Record<string, unknown>) => { sets.push(values); return chain; });
      return chain;
    }),
    insert: vi.fn(() => {
      const chain = queryChain(undefined);
      chain.values.mockImplementation((values: Record<string, unknown>) => { inserts.push(values); return chain; });
      return chain;
    }),
  };
  dbMock.transaction.mockImplementation(async (work: (t: typeof tx) => unknown) => work(tx));
  return { inserts, sets, tx };
}

describe('createBankAuthorization', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    encMock.encrypt.mockImplementation((value: string) => `enc(${value})`);
    configMock.getPaymentsConfig.mockResolvedValue({ enabled: true, holdDays: 10, payeeName: 'Top Tier' });
  });

  it('rejects a routing number with a bad checksum before touching the database', async () => {
    const out = await createBankAuthorization({ ...base, routingNumber: '021000022' });
    expect(out).toMatchObject({ result: 'rejected', code: 'INVALID_ROUTING' });
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('rejects a malformed account number, a missing signature and a stale wording version', async () => {
    expect(await createBankAuthorization({ ...base, accountNumber: '12' })).toMatchObject({ code: 'INVALID_ACCOUNT' });
    expect(await createBankAuthorization({ ...base, signerName: ' ' })).toMatchObject({ code: 'SIGNATURE_REQUIRED' });
    expect(await createBankAuthorization({ ...base, authorizationVersion: 'old' })).toMatchObject({ code: 'STALE_AUTHORIZATION_VERSION' });
  });

  it('refuses when the client has no active engagement of that id', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    expect(await createBankAuthorization(base)).toMatchObject({ result: 'rejected', code: 'NO_ACTIVE_ENGAGEMENT' });
  });

  it('encrypts the account number, supersedes the old authorization and audits without the number', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'e1' }]));
    const { inserts, sets } = recordingTx();
    const out = await createBankAuthorization(base);
    expect(out).toMatchObject({ result: 'created', last4: '6789' });
    expect(sets[0]).toMatchObject({ status: 'superseded' });
    const authRow = inserts.find((row) => 'accountNumberEncrypted' in row)!;
    expect(authRow.accountNumberEncrypted).toBe('enc(123456789)');
    expect(authRow.last4).toBe('6789');
    expect(JSON.stringify(inserts)).not.toContain('"123456789"');
    const audit = inserts.find((row) => row.action === 'bank_authorization_created')!;
    expect(audit.details as string).not.toContain('123456789');
    expect(noticeMock.notifyAuthorizationReceived).toHaveBeenCalled();
  });

  it('fails the pending attempts of the superseded authorization in the same transaction, with an audit row each', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'e1' }]));
    const { inserts, sets } = recordingTx([{ id: 'old' }], [{ id: 'att-1', invoiceId: 'inv-1', clientId: 'c1' }]);
    await createBankAuthorization(base);
    expect(sets[1]).toMatchObject({ status: 'failed', failedReason: 'authorization superseded' });
    const audit = inserts.find((row) => row.action === 'payment_attempt_cancelled')!;
    expect(audit).toMatchObject({ clientId: 'c1', invoiceId: 'inv-1' });
    expect(JSON.parse(audit.details as string)).toEqual({ attempt_id: 'att-1', reason: 'authorization superseded' });
    expect(audit.details as string).not.toContain('123456789');
  });

  it('touches no attempts when there was no previous authorization', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'e1' }]));
    const { sets } = recordingTx([]);
    await createBankAuthorization(base);
    expect(sets).toHaveLength(1);
  });
});

describe('revokeBankAuthorization', () => {
  beforeEach(() => vi.resetAllMocks());

  it('revokes an active authorization and audits it', async () => {
    const { inserts, sets } = recordingTx([{ id: 'a1', last4: '6789' }]);
    const out = await revokeBankAuthorization({ authorizationId: 'a1', clientId: 'c1', by: 'client', reason: 'Client asked', actorUserId: null, ipAddress: null, now: NOW });
    expect(out).toEqual({ result: 'revoked' });
    expect(sets[0]).toMatchObject({ status: 'revoked', revokedByKind: 'client', revokedReason: 'Client asked' });
    expect(inserts.some((row) => row.action === 'bank_authorization_revoked')).toBe(true);
  });

  it('fails only the pending attempts of the revoked authorization, with an audit row each', async () => {
    const { inserts, sets, tx } = recordingTx([{ id: 'a1', last4: '6789' }], [
      { id: 'att-1', invoiceId: 'inv-1', clientId: 'c1' },
      { id: 'att-2', invoiceId: 'inv-2', clientId: 'c1' },
    ]);
    await revokeBankAuthorization({ authorizationId: 'a1', clientId: 'c1', by: 'staff', reason: 'Client called', actorUserId: 'u1', ipAddress: '1.2.3.4', now: NOW });
    expect(sets[1]).toMatchObject({ status: 'failed', failedReason: 'authorization revoked', updatedAt: NOW });
    // Filtered to this authorization and to pending only: a submitted (deposited) attempt is left alone.
    const attemptsWhere = (tx.update.mock.results[1].value as { where: ReturnType<typeof vi.fn> }).where.mock.calls[0][0] as { parts: Array<{ op: string; value?: unknown; values?: unknown }> };
    expect(attemptsWhere.parts).toEqual([
      expect.objectContaining({ op: 'inArray', values: ['a1'] }),
      expect.objectContaining({ op: 'eq', value: 'pending' }),
    ]);
    const audits = inserts.filter((row) => row.action === 'payment_attempt_cancelled');
    expect(audits.map((row) => JSON.parse(row.details as string))).toEqual([
      { attempt_id: 'att-1', reason: 'authorization revoked' },
      { attempt_id: 'att-2', reason: 'authorization revoked' },
    ]);
    expect(audits[0]).toMatchObject({ performedById: 'u1', invoiceId: 'inv-1' });
  });

  it('fails no attempts when the authorization was not active', async () => {
    const { sets } = recordingTx([], [{ id: 'att-1', invoiceId: 'inv-1', clientId: 'c1' }]);
    await revokeBankAuthorization({ authorizationId: 'a1', clientId: 'c1', by: 'staff', reason: 'x', actorUserId: 'u1', ipAddress: null, now: NOW });
    expect(sets).toHaveLength(1);
  });

  it('does nothing for an authorization that is not active', async () => {
    recordingTx([]);
    expect(await revokeBankAuthorization({ authorizationId: 'a1', clientId: 'c1', by: 'staff', reason: 'x', actorUserId: 'u1', ipAddress: null, now: NOW })).toEqual({ result: 'not_active' });
  });
});
