import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const authMock = vi.hoisted(() => ({ api: { getSession: vi.fn() } }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/auth', () => ({ auth: authMock }));
vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));

describe('GET /api/portal/invoices', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    authMock.api.getSession.mockResolvedValue({ user: { id: 'user-1' } });
  });

  it('rejects unauthenticated requests', async () => {
    authMock.api.getSession.mockResolvedValue(null);
    const { GET } = await import('@/app/api/portal/invoices/route');
    expect((await GET()).status).toBe(401);
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('returns an empty list when the user has no client profile', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    const { GET } = await import('@/app/api/portal/invoices/route');
    expect(await (await GET()).json()).toEqual({ invoices: [] });
  });

  it('returns the client invoices with proof and no internal ids', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1' }]))
      .mockReturnValueOnce(queryChain([
        { id: 'inv-1', invoiceNumber: 'INV-1', status: 'pending', amountCents: 5000, issuedAt: new Date('2027-01-10T00:00:00Z'), createdAt: new Date('2027-01-09T00:00:00Z') },
        { id: 'inv-2', invoiceNumber: 'INV-2', status: 'draft', amountCents: 100, issuedAt: null, createdAt: new Date('2027-01-09T00:00:00Z') },
      ]))
      .mockReturnValueOnce(queryChain([{ invoiceId: 'inv-1', kind: 'deletion', description: 'Midland, Collection, Experian', amountCents: 5000, deletionChargeId: 'chg-x' }]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([{ id: 'chg-x', status: 'invoiced', proofKind: 'report_absence', baselineReportId: 'rep-a', proofReportId: 'rep-b', proofDocumentName: null, accountNumberMasked: '999912345678', reinsertionFlaggedAt: null }]))
      .mockReturnValueOnce(queryChain([
        { id: 'rep-a', reportDate: new Date('2026-11-01T00:00:00Z'), uploadedAt: null, parseStatus: 'completed', parserReviewStatus: 'approved' },
        { id: 'rep-b', reportDate: null, uploadedAt: new Date('2027-01-05T00:00:00Z'), parseStatus: 'completed', parserReviewStatus: 'approved' },
      ]));
    const { GET } = await import('@/app/api/portal/invoices/route');
    const text = await (await GET()).text();
    const body = JSON.parse(text);
    expect(body.invoices).toHaveLength(1);
    expect(body.invoices[0]).toMatchObject({ invoiceNumber: 'INV-1', status: 'pending', totalCents: 5000, balanceCents: 5000 });
    expect(body.invoices[0].lines[0]).toMatchObject({ accountNumberMasked: '****5678', proof: { kind: 'report_absence', afterReportDate: '2027-01-05T00:00:00.000Z' } });
    for (const secret of ['chg-x', 'rep-a', 'rep-b', '999912345678', 'INV-2']) expect(text).not.toContain(secret);
  });

  it('orders lines with equal timestamps deterministically by kind, createdAt, decrypted description, and line id', async () => {
    const { encrypt } = await import('@/lib/encryption');
    const sameTime = new Date('2027-01-09T12:00:00Z');
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1' }]))
      .mockReturnValueOnce(queryChain([
        { id: 'inv-1', invoiceNumber: 'INV-1', status: 'pending', amountCents: 10000, issuedAt: new Date('2027-01-10T00:00:00Z'), createdAt: sameTime },
      ]))
      .mockReturnValueOnce(queryChain([
        { id: 'line-4', invoiceId: 'inv-1', kind: 'reinsertion_credit', description: encrypt('Credit: Alpha')!, amountCents: -5000, deletionChargeId: null, createdAt: sameTime },
        { id: 'line-3', invoiceId: 'inv-1', kind: 'deletion', description: encrypt('Zeta Bank, Collection, Equifax')!, amountCents: 5000, deletionChargeId: null, createdAt: sameTime },
        { id: 'line-2', invoiceId: 'inv-1', kind: 'deletion', description: encrypt('Alpha Bank, Collection, Equifax')!, amountCents: 5000, deletionChargeId: null, createdAt: sameTime },
        { id: 'line-1', invoiceId: 'inv-1', kind: 'deletion', description: encrypt('Alpha Bank, Collection, Equifax')!, amountCents: 2500, deletionChargeId: null, createdAt: sameTime },
      ]))
      .mockReturnValueOnce(queryChain([]));
    const { GET } = await import('@/app/api/portal/invoices/route');
    const body = await (await GET()).json();
    expect(body.invoices[0].lines.map((l: { description: string; amountCents: number }) => [l.description, l.amountCents])).toEqual([
      ['Alpha Bank, Collection, Equifax', 2500],
      ['Alpha Bank, Collection, Equifax', 5000],
      ['Zeta Bank, Collection, Equifax', 5000],
      ['Credit: Alpha', -5000],
    ]);
  });
});
