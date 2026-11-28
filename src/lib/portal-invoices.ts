import { summarizeInvoice, type InvoiceStatus, type LedgerEntry } from '@/lib/invoice-ledger';

export interface PortalInvoice {
  id: string;
  invoiceNumber: string;
  status: 'pending' | 'paid' | 'refunded';
  issuedAt: string;
  totalCents: number;
  balanceCents: number;
  lines: Array<{
    description: string;
    amountCents: number;
    proof:
      | null
      | { kind: 'report_absence'; beforeReportDate: string | null; afterReportDate: string | null }
      | { kind: 'bureau_letter'; letterName: string | null };
    accountNumberMasked: string | null;
  }>;
}

export interface PortalInvoiceSource {
  id: string;
  invoiceNumber: string;
  status: InvoiceStatus;
  amountCents: number;
  issuedAt: Date | null;
  createdAt: Date;
  payments: LedgerEntry[];
}

export interface PortalLineSource {
  kind: 'deletion' | 'credit_audit' | 'reinsertion_credit' | 'legacy';
  description: string;
  amountCents: number;
  deletionChargeId: string | null;
}

export interface PortalChargeSource {
  id: string;
  status: string;
  proofKind: 'report_absence' | 'bureau_letter';
  baselineReportId: string | null;
  proofReportId: string | null;
  proofDocumentName: string | null;
  accountNumberMasked: string | null;
  reinsertionFlaggedAt: Date | null;
}

export interface PortalReportSource {
  id: string;
  reportDate: Date | null;
  uploadedAt: Date | null;
  parseStatus: string | null;
  parserReviewStatus: string | null;
}

/** Charge states in which the stored proof still supports the line. */
const PROOF_VALID_STATUSES = new Set(['verified', 'invoiced']);

/** Same rule as deletion-charge-store's maskAccountNumber, kept here so this module stays free of database imports. */
function maskAccountNumber(value: string | null): string | null {
  if (!value) return null;
  if (/[*xX•]/.test(value)) return value;
  return value.length <= 4 ? '****' : `****${value.slice(-4)}`;
}

function approvedReportDate(reports: Map<string, PortalReportSource>, id: string | null): string | null {
  if (!id) return null;
  const report = reports.get(id);
  if (!report || report.parseStatus !== 'completed' || report.parserReviewStatus !== 'approved') return null;
  const date = report.reportDate ?? report.uploadedAt;
  return date ? date.toISOString() : null;
}

/** Client-facing shape of one invoice, or null when the client must not see it (draft or void). */
export function toPortalInvoice(
  invoice: PortalInvoiceSource,
  lines: PortalLineSource[],
  charges: PortalChargeSource[],
  reports: PortalReportSource[],
): PortalInvoice | null {
  const summary = summarizeInvoice({ amountCents: invoice.amountCents, status: invoice.status }, invoice.payments);
  if (summary.status !== 'pending' && summary.status !== 'paid' && summary.status !== 'refunded') return null;

  const chargeById = new Map(charges.map((charge) => [charge.id, charge]));
  const reportById = new Map(reports.map((report) => [report.id, report]));

  return {
    id: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    status: summary.status,
    issuedAt: (invoice.issuedAt ?? invoice.createdAt).toISOString(),
    totalCents: invoice.amountCents,
    balanceCents: summary.balanceCents,
    lines: lines.map((line) => {
      const charge = line.kind === 'deletion' && line.deletionChargeId ? chargeById.get(line.deletionChargeId) : undefined;
      const valid = charge && PROOF_VALID_STATUSES.has(charge.status) && !charge.reinsertionFlaggedAt;
      let proof: PortalInvoice['lines'][number]['proof'] = null;
      if (charge && valid) {
        proof = charge.proofKind === 'bureau_letter'
          ? { kind: 'bureau_letter', letterName: charge.proofDocumentName }
          : {
              kind: 'report_absence',
              beforeReportDate: approvedReportDate(reportById, charge.baselineReportId),
              afterReportDate: approvedReportDate(reportById, charge.proofReportId),
            };
      }
      return {
        description: line.description,
        amountCents: line.amountCents,
        proof,
        accountNumberMasked: charge ? maskAccountNumber(charge.accountNumberMasked) : null,
      };
    }),
  };
}
