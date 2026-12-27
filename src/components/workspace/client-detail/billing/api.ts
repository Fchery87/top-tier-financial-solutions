import type { NegativeItemType } from '@/db/schema';
import type { SpecificBureau } from '@/lib/tradeline-matching';
import type { FeePrices } from '@/lib/fee-terms';
import type { TypeChoice } from '@/lib/deletion-type-choices';

export type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number; body: ApiErrorBody };

export interface PossibleDuplicateCharge {
  id: string;
  round: number;
  status: ChargeStatus;
  creditor_name: string;
  account_number_masked: string | null;
  detected_at: string;
}

export interface ApiErrorBody {
  code?: string;
  error?: string;
  messages?: string[];
  invoice_id?: string;
  draft_error?: string;
  possible_duplicates?: PossibleDuplicateCharge[];
}

async function call<T>(url: string, init?: RequestInit): Promise<ApiResult<T>> {
  try {
    const response = await fetch(url, init);
    const body = await response.json().catch(() => ({}));
    if (response.ok) return { ok: true, data: body as T };
    return { ok: false, status: response.status, body: body as ApiErrorBody };
  } catch {
    return { ok: false, status: 0, body: { error: 'Network error. Check your connection and try again.' } };
  }
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

export type ChargeStatus = 'detected' | 'needs_review' | 'verified' | 'invoiced' | 'reversed' | 'rejected' | string;

export interface Charge {
  id: string;
  bureau: SpecificBureau;
  creditorName: string;
  accountNumberMasked: string | null;
  itemType: NegativeItemType;
  amountCents: number;
  status: ChargeStatus;
  disputeRound: number;
  proofKind: 'report_absence' | 'bureau_letter';
  matchConfidence: number | null;
  matchSignals: Record<string, unknown> | null;
  typeChoices?: TypeChoice[];
  matchSignalsUnreadable?: boolean;
  baselineReportId: string | null;
  proofReportId: string | null;
  proofDocumentName: string | null;
  reinsertionFlaggedAt: string | null;
  reinsertionReportId?: string | null;
  invoiceLineItemId: string | null;
  creditLineItemId?: string | null;
  refundPaymentId?: string | null;
  disputeId?: string | null;
  serviceEngagementId?: string;
}

export interface FeeTermsDto {
  id: string;
  status: 'draft' | 'locked';
  prices: FeePrices;
  clientAgreementId: string | null;
}

export interface RoundInvoice {
  id: string;
  invoiceNumber: string;
  serviceEngagementId: string | null;
  disputeRound: number | null;
  lateRemovals?: boolean;
  status: string | null;
  amountCents: number;
  lines: Array<{ id: string; kind: string; description: string; amountCents: number; deletionChargeId: string | null }>;
}

export const loadFeeTerms = (clientId: string, engagementId: string) =>
  call<{ terms: FeeTermsDto | null }>(`/api/workspace/clients/${clientId}/fee-terms?engagementId=${encodeURIComponent(engagementId)}`);
export const createFeeTerms = (clientId: string, engagementId: string) =>
  call<{ id: string }>(`/api/workspace/clients/${clientId}/fee-terms`, json('POST', { engagementId }));
export const reviseFeeTerms = (clientId: string, engagementId: string) =>
  call<{ id: string }>(`/api/workspace/clients/${clientId}/fee-terms`, json('POST', { engagementId, action: 'revise' }));
export const saveFeeTerms = (clientId: string, engagementId: string, prices: FeePrices) =>
  call<{ ok: true }>(`/api/workspace/clients/${clientId}/fee-terms`, json('PUT', { engagementId, prices }));

export const loadCharges = (clientId: string) => call<{ charges: Charge[] }>(`/api/workspace/clients/${clientId}/deletion-charges`);
export const detectDeletions = (clientId: string, engagementId: string, reportId: string) =>
  call<{ created: number }>(`/api/workspace/clients/${clientId}/deletion-charges/detect`, json('POST', { engagementId, reportId }));
export const backfillDeletions = (clientId: string, engagementId: string) =>
  call<{ created: number; skipped: Array<{ disputeId: string; reason: string }> }>(
    `/api/workspace/clients/${clientId}/deletion-charges/backfill`,
    json('POST', { engagementId }),
  );
export const reviewCharge = (
  chargeId: string,
  body: {
    clientId: string;
    action: 'verify' | 'reject';
    reason?: string;
    acknowledgedFlag?: boolean;
    chosenItemType?: NegativeItemType;
    confirmedDifferentFrom?: string[];
  },
) =>
  call<{ status: string; draft_invoice_id: string | null; draft_error?: string }>(`/api/workspace/deletion-charges/${chargeId}`, json('PATCH', body));
export const resolveReinsertion = (chargeId: string, body: { clientId: string; action: 'confirm' | 'dismiss' | 'settle_by_refund'; reason?: string; refundPaymentId?: string }) =>
  call<{ status: string }>(`/api/workspace/deletion-charges/${chargeId}/reinsertion`, json('POST', body));
export interface LetterTarget {
  disputeId: string;
  negativeItemId: string;
  bureau: 'transunion' | 'experian' | 'equifax';
  round: number;
  creditorName: string;
  accountNumberMasked: string | null;
}
export const loadLetterTargets = (clientId: string, engagementId: string) =>
  call<{ items: LetterTarget[]; missingSendDate: number; underReview: number; unreadable: number }>(
    `/api/workspace/clients/${clientId}/deletion-charges/letter?engagementId=${encodeURIComponent(engagementId)}`,
  );
export const uploadLetter = (clientId: string, engagementId: string, file: File, items: LetterTarget[]) => {
  const form = new FormData();
  form.append('file', file);
  form.append('engagementId', engagementId);
  form.append('items', JSON.stringify(items.map(({ disputeId, negativeItemId, bureau }) => ({ disputeId, negativeItemId, bureau }))));
  return call<{ created: number; needsReview: number; skipped: Array<{ disputeId: string; reason: string }> }>(
    `/api/workspace/clients/${clientId}/deletion-charges/letter`,
    { method: 'POST', body: form },
  );
};

export const loadRoundInvoices = (clientId: string) => call<{ invoices: RoundInvoice[] }>(`/api/workspace/clients/${clientId}/round-invoices`);
export const createRoundInvoice = (clientId: string, engagementId: string, round: number) =>
  call<{ invoice_id: string; total_cents: number }>(`/api/workspace/clients/${clientId}/round-invoices`, json('POST', { engagementId, round }));
export const createLateRemovalsInvoice = (clientId: string, engagementId: string) =>
  call<{ invoice_id: string; total_cents: number }>(`/api/workspace/clients/${clientId}/round-invoices`, json('POST', { engagementId, lateRemovals: true }));
export const issueRoundInvoice = (invoiceId: string) =>
  call<{ status: string }>(`/api/workspace/billing/invoices/${invoiceId}/issue`, json('POST', {}));
export const voidRoundInvoice = (invoiceId: string, reason: string) =>
  call<{ status: string }>(`/api/workspace/billing/invoices/${invoiceId}/void`, json('POST', { reason }));
export interface FeeScheduleDto {
  id: string;
  name: string;
  version: number;
  status: 'draft' | 'active' | 'retired' | string;
  activatedAt: string | null;
  prices: FeePrices;
}

export const loadFeeSchedules = () => call<{ schedules: FeeScheduleDto[] }>('/api/workspace/billing/fee-schedules');
export const createFeeSchedule = (name: string, prices: FeePrices) =>
  call<{ id: string; version: number }>('/api/workspace/billing/fee-schedules', json('POST', { name, prices }));
export const updateFeeSchedule = (id: string, prices: FeePrices) =>
  call<{ ok: true }>(`/api/workspace/billing/fee-schedules/${id}`, json('PUT', { prices }));
export const activateFeeSchedule = (id: string) =>
  call<{ ok: true }>(`/api/workspace/billing/fee-schedules/${id}`, json('POST', { action: 'activate' }));

export const reviewParse = (reportId: string, decision: 'approve' | 'reject') =>
  call<{ parser_review_status: string; billing_pending?: boolean }>(`/api/workspace/credit-reports/${reportId}/parser-review`, json('POST', { decision }));

export interface SavedAuditReport {
  id: string;
  generated_at: string | null;
  release_status: 'draft' | 'released';
  released_at: string | null;
  service_engagement_id: string | null;
  negative_items_count: number | null;
}
export interface CreditAuditEngagementOption { id: string; opened_at: string | null; status: string | null }

export const loadAuditReports = (clientId: string) =>
  call<{ reports: SavedAuditReport[]; credit_audit_engagements: CreditAuditEngagementOption[] }>(`/api/workspace/clients/${clientId}/audit-reports`);
export const saveAuditDraft = (clientId: string, serviceEngagementId: string | null) =>
  call<{ id: string }>(`/api/workspace/clients/${clientId}/audit-report`, json('POST', serviceEngagementId ? { service_engagement_id: serviceEngagementId } : {}));
export const releaseAuditReport = (reportId: string) =>
  call<{ status: string; services_rendered_event_id: string | null }>(`/api/workspace/audit-reports/${reportId}/release`, json('POST', {}));

const MESSAGES: Record<string, string> = {
  VERSION_CONFLICT: 'Another price list version was being created at the same time. Try again.',
  ACTIVATION_CONFLICT: 'Another price list was activated at the same time. The list has been refreshed; review it and try again.',
  NOT_DRAFT: 'Only a draft price list can be edited or activated. The list has been refreshed.',
  ALREADY_RELEASED: 'This report was already released to the client.',
  CHARGES_CONFIRMED: 'This report cannot be rejected yet: charges that cite it are verified or invoiced. Reject the verified charges, and void or reverse the invoiced ones, first.',
  PARSE_NOT_COMPLETED: 'This report has not finished parsing yet.',
  PROOF_REPORT_NOT_APPROVED: 'The report behind this deletion has not been approved in parser review yet. Approve the report first.',
  PROOF_REQUIRED: 'This deletion has no proof on file. Reject it, then upload the bureau letter that shows the item was removed.',
  ENGAGEMENT_NOT_FOUND: 'Engagement not found for this client.',
  STATUS_CHANGED: 'This charge changed while you were looking at it. The list has been refreshed; review it again.',
  NOT_PAY_PER_DELETE: 'This client is not billed per deletion.',
  ACKNOWLEDGEMENT_REQUIRED: 'Confirm you checked the flagged signal before verifying.',
  ITEM_TYPE_REQUIRED: 'This account has more than one type. Choose which one sets the price.',
  ITEM_TYPE_NOT_ALLOWED: 'That type was not on this account at this bureau. The list has been refreshed; choose again.',
  INVALID_TRANSITION: 'This charge can no longer be changed that way. The list has been refreshed.',
  NOTHING_TO_BILL: 'There are no verified deletions left to bill.',
  ROUND_ALREADY_INVOICED: 'This round already has an invoice.',
  LATE_INVOICE_DRAFT_EXISTS: 'A late-removals draft already exists for this engagement. Issue or void it before creating another.',
  INVOICE_NOT_PAYABLE: 'This invoice cannot be issued yet.',
  TOTAL_MISMATCH: 'The invoice total does not match its lines. Void the draft and bill the round again.',
  REINSERTION_FLAGGED: 'A deletion on this invoice is flagged as reinserted. Resolve the flag before issuing.',
  CREDIT_NOT_OPEN: 'A credit on this invoice was already applied elsewhere. Void the draft and bill the round again.',
  REFUND_NOT_FOUND: 'Choose a recorded refund for this client.',
  REFUND_INSUFFICIENT: 'That refund is too small to cover this credit and the credits it already settles.',
  REFUND_NOT_ELIGIBLE: 'That refund cannot settle this credit. It may belong to a voided invoice or predate the reversal.',
  NOT_REVERSED: 'Only a reversed charge with an open credit can be settled by refund.',
  NOT_FLAGGED: 'This charge no longer has a reinsertion flag. The list has been refreshed.',
  REFUND_EXCEEDS_UNCREDITED: 'Part of this payment is owed back as a credit for a reinserted item. Refund no more than the uncredited amount, then settle the credit with that refund.',
  FEE_TERMS_NOT_LOCKED: "Fee terms are not locked for this engagement. Deletions can't be priced until the agreement is signed.",
};

/** Plain-language text for a refused request. Never shows an internal code. */
export function describeError(body: ApiErrorBody): string {
  if (body.messages?.length) return body.messages.join(' ');
  if (body.code === 'POSSIBLE_DUPLICATE_CHARGE') {
    return body.error || 'This client already has a deletion charge for this account at this bureau. Check the existing charge, or confirm this is a different account.';
  }
  if (body.code === 'INVOICE_UNPAID_VOID_FIRST') {
    return `${body.error ?? 'This charge is on an unpaid invoice.'} If a credit from this charge was applied on another invoice, release that credit first.`;
  }
  return (body.code && MESSAGES[body.code]) || body.error || 'Something went wrong. Try again.';
}
