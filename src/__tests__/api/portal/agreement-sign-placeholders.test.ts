import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { computeCancellationDeadline, formatCancellationDeadline } from '@/lib/client-agreements/business-days';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), transaction: vi.fn() }));
const lockMock = vi.hoisted(() => vi.fn());
const getSessionMock = vi.hoisted(() => vi.fn());
const requestHooksMock = vi.hoisted(() => ({ onAgreementSigned: vi.fn(), onAgreementExpired: vi.fn() }));
const portalClientMock = vi.hoisted(() => ({ findPortalClientId: vi.fn() }));
const decryptClientNameMock = vi.hoisted(() => vi.fn());
const logServerEventMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/portal/client', () => portalClientMock);
vi.mock('@/lib/client-requests/hooks', () => requestHooksMock);
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: getSessionMock } } }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers({ 'user-agent': 'vitest', 'x-forwarded-for': '198.51.100.1' })) }));
vi.mock('@/lib/client-fee-terms-store', () => ({ lockTermsForAgreement: lockMock }));
vi.mock('@/lib/client-display-identity', () => ({ decryptClientName: decryptClientNameMock }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: logServerEventMock }));

const dialect = new PgDialect();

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
    decryptClientNameMock.mockReturnValue({ firstName: 'Jo', lastName: 'Client', fullName: 'Jo Client' });
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
    lockMock.mockResolvedValue({ result: 'locked' });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses with 400 INITIALS_REQUIRED when stored content needs initials not supplied, writing nothing (not even disclosures)', async () => {
    const lockedAgreementSelect = queryChain([{
      id: 'agr-1',
      clientId: 'client-1',
      status: 'pending',
      content: '<p>{{initial_documents}} {{initial_cancel}} {{client_signature}}</p>',
      expiresAt: null,
    }]);
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jo@example.com', firstName: 'Jo', lastName: 'Client' }]))
      .mockReturnValueOnce(lockedAgreementSelect);

    const res = await postSign({ initials: { initial_documents: 'JC' } });
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.code).toBe('INITIALS_REQUIRED');
    expect(lockedAgreementSelect.for).toHaveBeenCalledWith('update');
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown raw placeholder', '<p>DOB: {{client_dob}}</p><p>{{client_signature}}</p>'],
    ['tag-split placeholder', '<p>{<span>{company_address}</span>}</p><p>{{client_signature}}</p>'],
    ['unbalanced opening braces', '<p>{{unfinished</p><p>{{client_signature}}</p>'],
    ['unbalanced closing braces', '<p>unfinished}}</p><p>{{client_signature}}</p>'],
  ])('refuses a stale pending agreement containing %s with 409 AGREEMENT_INCOMPLETE and writes nothing', async (_label, content) => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jo@example.com', firstName: 'Jo', lastName: 'Client' }]))
      .mockReturnValueOnce(queryChain([{
        id: 'agr-1',
        clientId: 'client-1',
        status: 'pending',
        content,
        expiresAt: null,
      }]));

    const res = await postSign({});
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe('AGREEMENT_INCOMPLETE');
    expect(body.error).toMatch(/team|new copy/i);
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('still signs stored content that contains escaped &#123; entities from client/company/creditor values', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jo@example.com', firstName: 'Jo', lastName: 'Client' }]))
      .mockReturnValueOnce(queryChain([{
        id: 'agr-1',
        clientId: 'client-1',
        status: 'pending',
        content: '<p>Suite &#123;&#123;company_address&#125;&#125;</p><p>{{client_signature}}</p>',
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
  });

  it.each(['   ', '\t\n ', 'ab', '  a  ', '\u200B\u200B\u200B', '\u3164\u3164\u3164', '\u2800\u2800\u2800', 'a\u200Db'])('refuses blank or too-short typed signature %j with 400 before any DB access', async (signatureData) => {
    const res = await postSign({ signatureType: 'typed', signatureData });
    expect(res.status).toBe(400);
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('trims the typed signature when storing and printing it', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jo@example.com', firstName: 'Jo', lastName: 'Client' }]))
      .mockReturnValueOnce(queryChain([{
        id: 'agr-1',
        clientId: 'client-1',
        status: 'pending',
        content: '<p>Sig: {{client_signature}}</p>',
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

    const res = await postSign({ signatureType: 'typed', signatureData: '   Jo Client   ' });
    expect(res.status).toBe(200);
    const { readAgreementContent, readAgreementField } = await import('@/lib/db-encryption');
    const { isCiphertextValue } = await import('@/lib/encryption');
    const saved = signUpdate.set.mock.calls[0][0] as { signatureData: string; content: string };
    expect(isCiphertextValue(saved.signatureData)).toBe(true);
    expect(isCiphertextValue(saved.content)).toBe(true);
    const plainSignature = readAgreementField(saved.signatureData).value!;
    const plainContent = readAgreementContent(saved.content).value!;
    expect(plainSignature).toBe('Jo Client');
    expect(plainContent).toContain('>Jo Client</span>');
    expect(plainContent).not.toContain('   Jo Client   ');
  });

  it.each([
    ['decryption failed in first name', { firstName: '[decryption-failed]', lastName: 'Client', fullName: '[decryption-failed] Client' }],
    ['decryption failed in last name', { firstName: 'Jo', lastName: '[decryption-failed]', fullName: 'Jo [decryption-failed]' }],
    ['blank name', { firstName: '', lastName: '', fullName: '' }],
    ['whitespace name', { firstName: '  ', lastName: ' ', fullName: '   ' }],
  ])('refuses with 500 CLIENT_PII_UNREADABLE before any write when client name is unreadable (%s), logging without PII', async (_label, nameResult) => {
    decryptClientNameMock.mockReturnValue(nameResult);
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'secret@example.com', firstName: 'enc:Secret', lastName: 'enc:Name' }]));

    const res = await postSign({});
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.code).toBe('CLIENT_PII_UNREADABLE');
    expect(body.error).toMatch(/team/i);
    expect(body.error).not.toContain('decryption-failed');
    expect(body.error).not.toContain('secret@example.com');
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(logServerEventMock).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(logServerEventMock.mock.calls[0][0]);
    expect(logged).not.toContain('secret@example.com');
    expect(logged).not.toContain('Secret');
  });

  it('records only a disclosure ticked with exactly true, and asks the database for false or missing ticks', async () => {
    const unacknowledgedSelect = queryChain([{ disclosureType: 'right_to_cancel' }]);
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jo@example.com', firstName: 'Jo', lastName: 'Client' }]))
      .mockReturnValueOnce(queryChain([{ id: 'agr-1', clientId: 'client-1', status: 'pending', content: '<p>{{client_signature}}</p>', expiresAt: null }]))
      .mockReturnValueOnce(unacknowledgedSelect);
    const disclosureUpdate = queryChain(undefined);
    dbMock.update.mockReturnValue(disclosureUpdate);

    const res = await postSign({
      disclosureAcknowledgments: [
        { id: 'disc-1', acknowledged: true }, { id: 'disc-2', acknowledged: 'false' }, { id: 'disc-3', acknowledged: 1 }, { id: 'disc-4', acknowledged: false },
      ],
    });

    expect(res.status).toBe(400);
    expect(dbMock.update).toHaveBeenCalledTimes(1);
    expect(dialect.sqlToQuery(disclosureUpdate.where.mock.calls[0][0] as SQL).params).toEqual(['agr-1', 'disc-1']);
    const remaining = dialect.sqlToQuery(unacknowledgedSelect.where.mock.calls[0][0] as SQL);
    expect(remaining.sql).toContain('"acknowledged" = $2 or "disclosure_acknowledgments"."acknowledged" is null');
    expect(remaining.params).toEqual(['agr-1', false]);
  });

  it('rolls back disclosure acknowledgments inside the single transaction when unacknowledged disclosures remain', async () => {
    let rolledBack = false;
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => {
      try {
        return await callback(dbMock);
      } catch (err) {
        rolledBack = true;
        throw err;
      }
    });
    const lockedAgreementSelect = queryChain([{
      id: 'agr-1',
      clientId: 'client-1',
      status: 'pending',
      content: '<p>{{client_signature}}</p>',
      expiresAt: null,
    }]);
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jo@example.com', firstName: 'Jo', lastName: 'Client' }]))
      .mockReturnValueOnce(lockedAgreementSelect)
      .mockReturnValueOnce(queryChain([{ disclosureType: 'right_to_cancel' }]));
    dbMock.update.mockReturnValue(queryChain(undefined));

    const res = await postSign({});
    expect(res.status).toBe(400);
    expect(rolledBack).toBe(true);
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
    expect(lockedAgreementSelect.for).toHaveBeenCalledWith('update');
    expect(lockMock).not.toHaveBeenCalled();
    expect(requestHooksMock.onAgreementSigned).not.toHaveBeenCalled();
  });

  it('rolls back disclosure acknowledgments and signature when fee-terms locking rejects in the same transaction', async () => {
    let rolledBack = false;
    const lockedAgreementSelect = queryChain([{
      id: 'agr-1',
      clientId: 'client-1',
      status: 'pending',
      content: '<p>{{client_signature}}</p>',
      expiresAt: null,
    }]);
    const txMock = {
      select: vi.fn()
        .mockReturnValueOnce(lockedAgreementSelect)
        .mockReturnValueOnce(queryChain([])),
      update: vi.fn()
        .mockReturnValueOnce(queryChain(undefined))
        .mockReturnValueOnce(queryChain([{ id: 'agr-1' }])),
      insert: vi.fn(),
    };
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof txMock) => unknown) => {
      try {
        return await callback(txMock);
      } catch (err) {
        rolledBack = true;
        throw err;
      }
    });
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jo@example.com', firstName: 'Jo', lastName: 'Client' }]));
    lockMock.mockResolvedValue({ result: 'rejected', status: 409, code: 'FEE_TERMS_CHANGED', error: 'Terms changed' });

    const res = await postSign({});
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'FEE_TERMS_CHANGED' });
    expect(rolledBack).toBe(true);
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
    expect(lockedAgreementSelect.for).toHaveBeenCalledWith('update');
    expect(txMock.update).toHaveBeenCalledTimes(2); // disclosure ack + sign update both inside tx
    expect(dbMock.update).not.toHaveBeenCalled(); // zero writes outside the transaction
    expect(lockMock).toHaveBeenCalledWith(txMock, { agreementId: 'agr-1', now: expect.any(Date) });
    expect(requestHooksMock.onAgreementSigned).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('expires a pending agreement with status = pending in WHERE and runs onAgreementExpired only when a row changed', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jo@example.com', firstName: 'Jo', lastName: 'Client' }]))
      .mockReturnValueOnce(queryChain([{
        id: 'agr-1',
        clientId: 'client-1',
        status: 'pending',
        content: '<p>{{client_signature}}</p>',
        expiresAt: new Date('2020-01-01T00:00:00.000Z'),
      }]));
    const expireUpdate = queryChain([]);
    dbMock.update.mockReturnValueOnce(expireUpdate);

    const res = await postSign({});
    expect(res.status).toBe(400);
    const whereSql = dialect.sqlToQuery(expireUpdate.where.mock.calls[0][0] as SQL);
    expect(whereSql.params).toEqual(['agr-1', 'pending']);
    expect(requestHooksMock.onAgreementExpired).not.toHaveBeenCalled();
  });

  it('fills signature_date (Eastern) and cancellation_deadline from the same signedAt across a UTC midnight boundary', async () => {
    vi.useFakeTimers();
    const afterMidnightUtc = new Date('2026-07-02T00:30:00.000Z'); // 8:30 PM EDT on July 1, 2026
    vi.setSystemTime(afterMidnightUtc);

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
    const body = await res.json();

    const { readAgreementContent } = await import('@/lib/db-encryption');
    const { isCiphertextValue } = await import('@/lib/encryption');
    const saved = signUpdate.set.mock.calls[0][0] as { content: string; signedAt: Date; cancellationDeadline: Date };
    expect(isCiphertextValue(saved.content)).toBe(true);
    const plainContent = readAgreementContent(saved.content).value!;
    expect(saved.signedAt.toISOString()).toBe('2026-07-02T00:30:00.000Z');
    const expectedDeadline = computeCancellationDeadline(saved.signedAt);
    expect(saved.cancellationDeadline.toISOString()).toBe(expectedDeadline.toISOString());
    const expectedDeadlineLabel = formatCancellationDeadline(saved.cancellationDeadline);

    // Eastern date at 2026-07-02T00:30:00Z is July 1, 2026 (7/1/2026), NOT July 2 (UTC).
    expect(plainContent).toContain('Date: 7/1/2026');
    expect(plainContent).not.toContain('Date: 7/2/2026');
    expect(plainContent).toContain(`Deadline: ${expectedDeadlineLabel}`);
    expect(plainContent).not.toContain('{{');
    expect(body.signed_at).toBe(saved.signedAt.toISOString());
    expect(body.cancellation_deadline).toBe(saved.cancellationDeadline.toISOString());
    expect(body.cancellation_deadline_label).toBe(expectedDeadlineLabel);
    expect(lockMock).toHaveBeenCalledWith(dbMock, { agreementId: 'agr-1', now: saved.signedAt });
    expect(requestHooksMock.onAgreementSigned).toHaveBeenCalledWith('client-1', saved.signedAt);
  });

  it('never rewrites an already signed or cancelled agreement', async () => {
    for (const status of ['signed', 'cancelled'] as const) {
      vi.clearAllMocks();
      portalClientMock.findPortalClientId.mockResolvedValue('client-1');
      getSessionMock.mockResolvedValue({ user: { id: 'u1' } });
      decryptClientNameMock.mockReturnValue({ firstName: 'Jo', lastName: 'Client', fullName: 'Jo Client' });
      dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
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
    }
  });
});
