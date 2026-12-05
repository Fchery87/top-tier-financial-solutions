import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn() }));
const encMock = vi.hoisted(() => ({ decrypt: vi.fn(() => '123456789') }));
const configMock = vi.hoisted(() => ({ getPaymentsConfig: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/encryption', () => encMock);
vi.mock('@/lib/payments/config', () => configMock);

import { loadDraftPrintData, openDraftReveal, REVEAL_WINDOW_MS } from '@/lib/payments/draft-print';

const NOW = new Date('2027-03-20T12:00:00.000Z');
const base = { attemptId: 'att-1', clientId: 'c1', actorUserId: 'u1', ipAddress: null, now: NOW };
const row = (overrides: Record<string, unknown> = {}) => ({
  id: 'att-1', method: 'demand_draft', status: 'pending', amountCents: 25000, revealOpenedAt: NOW,
  invoiceNumber: 'INV-1', invoiceStatus: 'pending', authStatus: 'active', routingNumber: '021000021', accountNumberEncrypted: 'enc', signerName: 'Pat Client',
  ...overrides,
});

function setup(attempt: unknown) {
  const inserts: Array<Record<string, unknown>> = [];
  const sets: Array<Record<string, unknown>> = [];
  dbMock.select.mockReturnValueOnce(queryChain(attempt ? [attempt] : []));
  dbMock.update.mockImplementation(() => {
    const chain = queryChain([{ id: 'att-1' }]);
    chain.set.mockImplementation((v: Record<string, unknown>) => { sets.push(v); return chain; });
    return chain;
  });
  dbMock.insert.mockImplementation(() => {
    const chain = queryChain(undefined);
    chain.values.mockImplementation((v: Record<string, unknown>) => { inserts.push(v); return chain; });
    return chain;
  });
  return { inserts, sets };
}

describe('draft print', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    encMock.decrypt.mockReturnValue('123456789');
    configMock.getPaymentsConfig.mockResolvedValue({ enabled: true, holdDays: 10, payeeName: 'Top Tier' });
  });

  it('opens a reveal window and audits it', async () => {
    const { sets, inserts } = setup(row({ revealOpenedAt: null }));
    expect(await openDraftReveal(base)).toEqual({ result: 'ok' });
    expect(sets[0]).toMatchObject({ revealOpenedAt: NOW });
    expect(inserts.some((r) => r.action === 'bank_details_reveal_opened')).toBe(true);
  });

  it('refuses ACH attempts, closed attempts, a revoked authorization and a missing payee', async () => {
    setup(row({ method: 'ach' }));
    expect(await openDraftReveal(base)).toMatchObject({ code: 'WRONG_STATE' });
    setup(row({ status: 'settled' }));
    expect(await openDraftReveal(base)).toMatchObject({ code: 'WRONG_STATE' });
    setup(row({ authStatus: 'revoked' }));
    expect(await openDraftReveal(base)).toMatchObject({ code: 'AUTHORIZATION_NOT_ACTIVE' });
    configMock.getPaymentsConfig.mockResolvedValue({ enabled: true, holdDays: 10, payeeName: '' });
    setup(row());
    expect(await openDraftReveal(base)).toMatchObject({ code: 'PAYEE_NOT_CONFIGURED' });
  });

  it('refuses both verbs when the invoice is no longer pending and never decrypts', async () => {
    setup(row({ invoiceStatus: 'void' }));
    expect(await openDraftReveal(base)).toMatchObject({ result: 'refused', code: 'WRONG_STATE', reason: 'The invoice is no longer open for collection' });
    setup(row({ invoiceStatus: 'void' }));
    expect(await loadDraftPrintData({ ...base, actorEmail: 'a@b.c' })).toMatchObject({ result: 'refused', code: 'WRONG_STATE' });
    expect(encMock.decrypt).not.toHaveBeenCalled();
  });

  it('serves the print data inside the window and audits the view without the number', async () => {
    const { inserts } = setup(row());
    const out = await loadDraftPrintData({ ...base, actorEmail: 'admin@example.com' });
    expect(out).toMatchObject({ result: 'ok', data: { accountNumber: '123456789', routingNumber: '021000021', printedBy: 'admin@example.com' } });
    const audit = inserts.find((r) => r.action === 'draft_print_file_viewed')!;
    expect(String(audit.details)).not.toContain('123456789');
  });

  it('refuses when the reveal was never opened or has expired', async () => {
    setup(row({ revealOpenedAt: null }));
    expect(await loadDraftPrintData({ ...base, actorEmail: 'a@b.c' })).toMatchObject({ code: 'REVEAL_NOT_OPEN' });
    setup(row({ revealOpenedAt: new Date(NOW.getTime() - REVEAL_WINDOW_MS - 1) }));
    expect(await loadDraftPrintData({ ...base, actorEmail: 'a@b.c' })).toMatchObject({ code: 'REVEAL_NOT_OPEN' });
    expect(encMock.decrypt).not.toHaveBeenCalled();
  });
});
