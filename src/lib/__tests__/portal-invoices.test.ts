import { describe, expect, it } from 'vitest';
import { toPortalInvoice, type PortalInvoiceSource } from '@/lib/portal-invoices';

const invoice: PortalInvoiceSource = {
  id: 'inv-internal-1',
  invoiceNumber: 'INV-0001',
  status: 'pending',
  amountCents: 8000,
  issuedAt: new Date('2027-01-10T00:00:00Z'),
  createdAt: new Date('2027-01-09T00:00:00Z'),
  payments: [],
};
const reports = [
  { id: 'rep-base', reportDate: new Date('2026-11-01T00:00:00Z'), uploadedAt: new Date('2026-11-02T00:00:00Z'), parseStatus: 'completed', parserReviewStatus: 'approved' },
  { id: 'rep-after', reportDate: null, uploadedAt: new Date('2027-01-05T00:00:00Z'), parseStatus: 'completed', parserReviewStatus: 'approved' },
  { id: 'rep-unapproved', reportDate: new Date('2027-01-06T00:00:00Z'), uploadedAt: new Date('2027-01-06T00:00:00Z'), parseStatus: 'completed', parserReviewStatus: 'needs_review' },
];
const charge = (over: Partial<Parameters<typeof toPortalInvoice>[2][number]> = {}) => ({
  id: 'chg-secret', status: 'invoiced', proofKind: 'report_absence' as const, baselineReportId: 'rep-base', proofReportId: 'rep-after',
  proofDocumentName: null, accountNumberMasked: '1234567890', reinsertionFlaggedAt: null, ...over,
});
const dLine = { id: 'line-secret', kind: 'deletion' as const, description: 'Midland, Collection, Experian', amountCents: 8000, deletionChargeId: 'chg-secret' };

describe('toPortalInvoice', () => {
  it('excludes draft and void invoices', () => {
    expect(toPortalInvoice({ ...invoice, status: 'draft' }, [], [], [])).toBeNull();
    expect(toPortalInvoice({ ...invoice, status: 'void' }, [], [], [])).toBeNull();
  });

  it('gives deletion lines proof dates from approved reports, falling back to upload date, masked account', () => {
    const result = toPortalInvoice(invoice, [dLine], [charge()], reports)!;
    expect(result.lines[0]).toEqual({
      description: 'Midland, Collection, Experian', amountCents: 8000,
      proof: { kind: 'report_absence', beforeReportDate: '2026-11-01T00:00:00.000Z', afterReportDate: '2027-01-05T00:00:00.000Z' },
      accountNumberMasked: '****7890',
    });
  });

  it('never uses dates from reports that are not approved', () => {
    const result = toPortalInvoice(invoice, [dLine], [charge({ proofReportId: 'rep-unapproved' })], reports)!;
    expect(result.lines[0]!.proof).toEqual({ kind: 'report_absence', beforeReportDate: '2026-11-01T00:00:00.000Z', afterReportDate: null });
  });

  it('shows letter proof by name', () => {
    const result = toPortalInvoice(invoice, [dLine], [charge({ proofKind: 'bureau_letter', proofDocumentName: 'Experian response.pdf' })], reports)!;
    expect(result.lines[0]!.proof).toEqual({ kind: 'bureau_letter', letterName: 'Experian response.pdf' });
  });

  it('shows no proof for reversed, rejected or reinsertion-flagged charges', () => {
    for (const over of [{ status: 'reversed' }, { status: 'rejected' }, { reinsertionFlaggedAt: new Date() }]) {
      expect(toPortalInvoice(invoice, [dLine], [charge(over)], reports)!.lines[0]!.proof).toBeNull();
    }
  });

  it('shows credit lines as negative with no proof or account', () => {
    const credit = { id: 'line-credit', kind: 'reinsertion_credit' as const, description: 'Credit: Midland reappeared on Experian', amountCents: -8000, deletionChargeId: 'chg-secret' };
    const line = toPortalInvoice(invoice, [dLine, credit], [charge()], reports)!.lines[1]!;
    expect(line).toEqual({ description: 'Credit: Midland reappeared on Experian', amountCents: -8000, proof: null, accountNumberMasked: null });
  });

  it('takes balance and status from summarizeInvoice', () => {
    const paid = { ...invoice, payments: [{ kind: 'payment' as const, amountCents: 3000, receivedAt: new Date('2027-01-11T00:00:00Z') }] };
    expect(toPortalInvoice(paid, [dLine], [charge()], reports)).toMatchObject({ totalCents: 8000, balanceCents: 5000, status: 'pending' });
    const full = { ...invoice, payments: [{ kind: 'payment' as const, amountCents: 8000, receivedAt: new Date('2027-01-11T00:00:00Z') }] };
    expect(toPortalInvoice(full, [dLine], [charge()], reports)).toMatchObject({ balanceCents: 0, status: 'paid' });
  });

  it('reports a refunded invoice as refunded', () => {
    const refunded = { ...invoice, payments: [
      { kind: 'payment' as const, amountCents: 8000, receivedAt: new Date('2027-01-11T00:00:00Z') },
      { kind: 'refund' as const, amountCents: 8000, receivedAt: new Date('2027-01-12T00:00:00Z') },
    ] };
    expect(toPortalInvoice(refunded, [dLine], [charge()], reports)!.status).toBe('refunded');
  });

  it('falls back to the creation date when issuedAt is null', () => {
    expect(toPortalInvoice({ ...invoice, issuedAt: null }, [], [], reports)!.issuedAt).toBe('2027-01-09T00:00:00.000Z');
  });

  it('re-masks an unmasked number that merely contains an x', () => {
    const result = toPortalInvoice(invoice, [dLine], [charge({ accountNumberMasked: 'X12345678' })], reports)!;
    expect(result.lines[0]!.accountNumberMasked).toBe('****5678');
    expect(JSON.stringify(result)).not.toContain('12345678');
  });

  it('leaks no internal ids or match internals', () => {
    const json = JSON.stringify(toPortalInvoice(invoice, [dLine], [charge()], reports));
    for (const s of ['inv-internal-1', 'rep-base', 'rep-after', 'chg-secret', 'line-secret', 'matchSignals', 'confidence']) expect(json).not.toContain(s);
    expect(json).not.toContain('1234567890');
  });
});
