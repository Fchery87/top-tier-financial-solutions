import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const recordSensitiveReadMock = vi.hoisted(() => vi.fn());
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const headersMock = vi.hoisted(() => vi.fn());
const requestFactsMock = vi.hoisted(() => vi.fn());

// React cache() only exists inside the React server runtime; pass loaders straight through here.
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
}));
vi.mock('next/headers', () => ({ headers: headersMock }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: recordSensitiveReadMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/client-requests/store', () => ({ loadRequestFacts: requestFactsMock }));
vi.mock('@/lib/db-encryption', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db-encryption')>()),
  decryptClientData: vi.fn(() => ({ firstName: 'Ada', lastName: 'Lovelace', phone: '555-0100' })),
  decryptCreditAccountData: vi.fn(() => ({ creditorName: 'Creditor' })),
  decryptNegativeItemData: vi.fn(() => ({ creditorName: 'Creditor' })),
  decryptDisputeData: vi.fn(() => ({ creditorName: 'Creditor' })),
  readableCreditorName: vi.fn((value: string | null | undefined) => value ?? null),
  readableDecryptedValue: (value: string | null | undefined) => (value === '[decryption-failed]' ? null : value ?? null),
}));

import { recordMfaEnrollmentDenial } from '@/lib/capability-denial';
import { decryptClientData, decryptCreditAccountData, decryptNegativeItemData } from '@/lib/db-encryption';
import {
  loadClientCoreFor,
  loadClientEditableIdentity,
  loadClientEditableIdentityFor,
  loadClientCore,
  loadClientCreditDataFor,
  loadClientSummary,
  WorkspaceAccessError,
} from '@/lib/client-workspace/loaders';

const clientRow = {
  id: 'client-1', userId: null, leadId: null, firstName: 'enc', lastName: 'enc', email: 'ada@example.com', phone: 'enc',
  status: 'active', notes: null, convertedAt: null, createdAt: new Date('2026-08-01T00:00:00Z'), updatedAt: null,
  userName: null, userEmail: null,
};
const context = { clientId: 'client-1', actorUserId: 'staff-1', route: '/workspace/clients/client-1', requestId: 'req-9' };

/** Hands out one result per select() call, in call order; later calls get an empty result. */
function queueSelects(...results: unknown[][]) {
  const queue = [...results];
  dbMock.select.mockImplementation(() => queryChain(queue.length ? queue.shift()! : []));
}

beforeEach(() => {
  vi.resetAllMocks();
  recordSensitiveReadMock.mockResolvedValue(undefined);
  requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
  headersMock.mockResolvedValue(new Headers({ 'x-request-id': 'req-9' }));
  requestFactsMock.mockResolvedValue({ openRequests: 0, openDocumentRequests: 0, openReimportRequests: 0, rejectedDocuments: 0 });
});

describe('loadClientCoreFor', () => {
  it('records exactly one sensitive read with the given route and request id', async () => {
    queueSelects([clientRow]);
    const core = await loadClientCoreFor(context);

    expect(recordSensitiveReadMock).toHaveBeenCalledTimes(1);
    expect(recordSensitiveReadMock).toHaveBeenCalledWith(dbMock, {
      kind: 'client_record', actorUserId: 'staff-1', clientId: 'client-1', route: '/workspace/clients/client-1', requestId: 'req-9',
    });
    expect(core?.client).toMatchObject({ id: 'client-1', first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.com' });
    expect(core?.readiness.has_signed_agreement).toBe(false);
  });

  it('neither selects nor returns date of birth or SSN last 4', async () => {
    queueSelects([{ ...clientRow, dateOfBirth: 'enc', ssnLast4: 'enc' }]);
    const core = await loadClientCoreFor(context);
    expect(core?.client).not.toHaveProperty('date_of_birth');
    expect(core?.client).not.toHaveProperty('ssn_last_4');
    const selected = vi.mocked(decryptClientData).mock.calls[0][0] as Record<string, unknown>;
    expect(selected).not.toHaveProperty('dateOfBirth');
    expect(selected).not.toHaveProperty('ssnLast4');
  });

  it('returns null for a missing client without recording a read', async () => {
    queueSelects([]);
    expect(await loadClientCoreFor(context)).toBeNull();
    expect(recordSensitiveReadMock).not.toHaveBeenCalled();
  });
});

describe('loadClientEditableIdentity', () => {
  it('decrypts date of birth and SSN last 4 for the edit form and records its own sensitive read', async () => {
    vi.mocked(decryptClientData).mockReturnValueOnce({ dateOfBirth: '1990-01-02', ssnLast4: '1234' });
    queueSelects([{ id: 'client-1', dateOfBirth: 'enc', ssnLast4: 'enc' }]);
    expect(await loadClientEditableIdentityFor(context)).toEqual({ date_of_birth: '1990-01-02', ssn_last_4: '1234' });
    expect(recordSensitiveReadMock).toHaveBeenCalledTimes(1);
  });

  it('returns null and reads nothing without clients:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    expect(await loadClientEditableIdentity('client-1')).toBeNull();
    expect(requireCapabilityMock).toHaveBeenCalledWith('clients:write');
    expect(dbMock.select).not.toHaveBeenCalled();
  });
});

describe('loadClientCreditDataFor', () => {
  it('returns the credit data and never records a sensitive read', async () => {
    queueSelects();
    const data = await loadClientCreditDataFor('client-1');
    expect(data.negative_items_count).toBe(0);
    expect(data.disputes).toEqual([]);
    expect(recordSensitiveReadMock).not.toHaveBeenCalled();
  });

  it('returns effective (staff-corrected) values with disposition, source and corrected fields', async () => {
    vi.mocked(decryptCreditAccountData).mockImplementation((data) => ({ ...data, creditorName: String(data.creditorName).replace(/^enc:/, '') }));
    vi.mocked(decryptNegativeItemData).mockImplementation((data) => ({ ...data, creditorName: String(data.creditorName).replace(/^enc:/, '') }));
    const at = new Date('2026-12-01T00:00:00Z');
    const live = (targetKind: string, targetId: string, field: string, originalValue: string, correctedValue: string) =>
      ({ id: `k-${field}`, targetKind, targetId, field, originalValue, correctedValue, reason: 'Misread', createdById: 'u1', createdAt: at, supersededAt: null });
    queueSelects(
      [{ id: 'a1', creditorName: 'enc:MIDLND', accountNumber: '****1234', bureau: 'experian', balance: 1200, dateOpened: null, paymentHistoryGrid: null, accountType: 'collection' }],
      [live('credit_account', 'a1', 'account_number', '****1234', '****9876')],
      [
        { id: 'n1', creditAccountId: 'a1', creditorName: 'enc:MIDLND', originalCreditor: '[decryption-failed]', itemType: 'collection', amount: 1200, disposition: 'disputable', source: 'parsed', onExperian: true },
        { id: 'n2', creditAccountId: null, creditorName: 'enc:CHASE', itemType: 'late_payment', amount: null, disposition: 'not_disputing', source: 'manual', onEquifax: true },
      ],
      [live('negative_item', 'n1', 'creditor_name', 'MIDLND', 'Midland Funding')],
    );
    const data = await loadClientCreditDataFor('client-1');
    expect(data.credit_accounts[0]).toMatchObject({ id: 'a1', creditor_name: 'MIDLND', account_number: '****9876', corrected_fields: ['account_number'] });
    expect(data.negative_items).toEqual([
      expect.objectContaining({ id: 'n1', creditor_name: 'Midland Funding', original_creditor: null, disposition: 'disputable', source: 'parsed', corrected_fields: ['creditor_name'], account_type: 'collection' }),
      expect.objectContaining({ id: 'n2', creditor_name: 'CHASE', disposition: 'not_disputing', source: 'manual', corrected_fields: [] }),
    ]);
  });
});

describe('cached loaders', () => {
  it('read the actor and request id from the session and headers', async () => {
    queueSelects([clientRow]);
    await loadClientCore('client-1');
    expect(recordSensitiveReadMock).toHaveBeenCalledWith(dbMock, expect.objectContaining({
      actorUserId: 'staff-1', requestId: 'req-9', route: '/workspace/clients/client-1',
    }));
  });

  it('throws WorkspaceAccessError when the capability is refused', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    await expect(loadClientCore('client-1')).rejects.toBeInstanceOf(WorkspaceAccessError);
  });

  it('flags the refusal when it was caused by missing MFA enrollment', async () => {
    const requestHeaders = new Headers();
    headersMock.mockResolvedValue(requestHeaders);
    requireCapabilityMock.mockImplementation(async () => {
      recordMfaEnrollmentDenial(requestHeaders);
      return null;
    });
    await expect(loadClientCore('client-1')).rejects.toMatchObject({ mfaEnrollmentRequired: true });
  });

  it('does not flag an ordinary refusal as MFA', async () => {
    headersMock.mockResolvedValue(new Headers());
    requireCapabilityMock.mockResolvedValue(null);
    await expect(loadClientCore('client-1')).rejects.toMatchObject({ mfaEnrollmentRequired: false });
  });
});

describe('loadClientSummary', () => {
  it('builds the summary', async () => {
    // core: client, reports, analysis, scoreHistory, anyDispute, agreements, tasks, active engagement; then summary queries.
    queueSelects(
      [clientRow], [], [], [], [], [{ status: 'signed' }], [], [{ id: 'eng-1' }],
      [{ assignedTo: 'staff-2' }],
      [{ id: 'staff-2', name: 'Sam Staff' }],
      [{ id: 'eng-1', serviceType: 'credit_restoration', lifecycleStage: 'active_dispute_cycle' }],
      // Round 5 went to a collector and rounds 6-7 went to the CFPB, so none is a bureau round.
      [
        { round: 1 },
        { round: 3 },
        { round: 5, escalationPath: 'collector' },
        { round: 6, escalationPath: 'cfpb' },
        { round: 7, escalationPath: null, policyDecision: JSON.stringify({ targetRecipient: 'cfpb' }) },
        { round: 2 },
      ],
      [{ id: 'inv-1', amount: 10000, status: 'pending' }],
      [{ invoiceId: 'inv-1', kind: 'payment', amountCents: 2500, receivedAt: new Date() }],
      [{ id: 'dc-1' }, { id: 'dc-2' }],
      [],
      [
        { scoreTransunion: 600, scoreExperian: 610, scoreEquifax: null },
        { scoreTransunion: 640, scoreExperian: 605, scoreEquifax: null },
      ],
    );
    const summary = await loadClientSummary('client-1');

    expect(summary).toMatchObject({
      id: 'client-1', name: 'Ada Lovelace', email: 'ada@example.com',
      assignedTo: { id: 'staff-2', name: 'Sam Staff' },
      engagement: { id: 'eng-1', serviceType: 'credit_restoration', stage: 'active_dispute_cycle', round: 3 },
      activeEngagements: [{ id: 'eng-1', serviceType: 'credit_restoration', stage: 'active_dispute_cycle' }],
      canManageEngagements: true,
      archivedAt: null,
      scores: { transunion: 640, experian: 605, equifax: null, changeSinceFirst: { transunion: 40, experian: -5, equifax: null } },
      balanceDueCents: 7500,
      nextAction: { label: '2 deletions to review', href: '/workspace/clients/client-1/billing' },
      openRequestCount: 0,
    });
    expect(recordSensitiveReadMock).toHaveBeenCalledTimes(1);
  });

  it('counts waiting requests and lets open document requests and rejections drive the next action', async () => {
    queueSelects([clientRow], [], [], [], [], [{ status: 'signed' }], []);
    requestFactsMock.mockResolvedValue({ openRequests: 3, openDocumentRequests: 2, openReimportRequests: 0, rejectedDocuments: 1 });
    const summary = await loadClientSummary('client-1');
    expect(requestFactsMock).toHaveBeenCalledWith('client-1');
    expect(summary).toMatchObject({
      openRequestCount: 3,
      nextAction: { label: 'Waiting on 2 documents', href: '/workspace/clients/client-1/documents' },
    });

    requestFactsMock.mockResolvedValue({ openRequests: 0, openDocumentRequests: 0, openReimportRequests: 0, rejectedDocuments: 1 });
    queueSelects([clientRow], [], [], [], [], [{ status: 'signed' }], []);
    expect((await loadClientSummary('client-1'))?.nextAction?.label).toBe('1 document needs a new upload');
  });

  it('marks the re-import as due while an upload_credit_report request is waiting', async () => {
    queueSelects([clientRow], [], [], [], [], [{ status: 'signed' }], []);
    requestFactsMock.mockResolvedValue({ openRequests: 1, openDocumentRequests: 0, openReimportRequests: 1, rejectedDocuments: 0 });
    expect((await loadClientSummary('client-1'))?.nextAction?.label).toBe('New credit report due');
  });

  it('returns round null when only CFPB complaints or company letters were sent', async () => {
    for (const history of [
      [{ round: 2, escalationPath: 'cfpb' }, { round: 3, policyDecision: JSON.stringify({ targetRecipient: 'cfpb' }) }],
      [{ round: 2, escalationPath: 'collector' }, { round: 3, methodology: 'goodwill' }],
    ]) {
      queueSelects(
        [clientRow], [], [], [], [], [{ status: 'signed' }], [], [{ id: 'eng-1' }],
        [{ assignedTo: null }],
        [{ id: 'eng-1', serviceType: 'credit_restoration', lifecycleStage: 'active_dispute_cycle' }],
        history,
        [], [], [], [],
      );
      const summary = await loadClientSummary('client-1');
      expect(summary?.engagement?.round).toBeNull();
    }
    const disputeFields = dbMock.select.mock.calls.map(call => Object.keys(call[0] ?? {})).find(keys => keys.includes('round'));
    expect(disputeFields).toContain('policyDecision');
  });

  it('returns null for a missing client', async () => {
    queueSelects([]);
    expect(await loadClientSummary('missing')).toBeNull();
  });
});
