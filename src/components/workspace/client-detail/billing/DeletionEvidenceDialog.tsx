'use client';

import * as React from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/Button';
import { Textarea } from '@/components/ui/Textarea';
import type { NegativeItemType } from '@/db/schema';
import { formatCurrency, formatDate } from '@/lib/format';
import type { BackfillDetailReason, ReviewReason } from '@/lib/deletion-review-reasons';
import { ITEM_TYPE_LABEL } from '@/lib/fee-terms';
import { bureauName } from '@/lib/item-timeline';
import { Dialog } from './Dialog';
import { hasOpenCredit, isOpenReinsertionFlag } from './flags';
import { describeError, resolveReinsertion, reviewCharge, type Charge, type PossibleDuplicateCharge } from './api';

export interface ReportRef { id: string; report_date: string | null }
export interface InvoiceRef { id: string; invoice_number: string }
export interface RefundRef { id: string; invoice_id: string; amount_cents: number; received_at: string | null }

const REVIEW_REASON_TEXT: Record<ReviewReason, string> = {
  possible_transfer: 'A new collection on this bureau may be this debt sold or transferred. Check before verifying.',
  weak_candidate: 'Something similar is still on the report.',
  no_tradeline_identity: "This item has no date opened, so it can't be matched automatically.",
  pre_terms_dispute: 'This dispute was sent before the current fee terms were locked, or on or before the date of an older invoice. Check that this removal should be charged under the current terms and was not already billed.',
  letter_contradicted_by_report: 'A newer report still shows this item.',
  proof_report_rejected: "The report this deletion was based on was rejected in parser review. Check the item against a current report before verifying.",
  not_negative_at_bureau: 'This bureau reported the account, but not as negative. Check that this removal should be charged.',
  item_types_disagree: 'This account has items of different types at this bureau. Check the price before verifying: if it is wrong, reject this charge, because the price cannot be edited.',
  joined_without_key: 'The report does not say which rows are one account. This row only looks like the disputed one, so check the creditor and account number before verifying.',
  other_letter_unreadable: 'This letter went out before the fee terms, and another disputed account at this bureau could not be read. If a later letter covered this account, reject this charge and record that letter instead.',
  manual_item: 'Staff added this item by hand, so there is no parsed account to match. Check it against the report before verifying.',
  backfill: 'This is a past deletion added later. Check that it was not already billed before verifying.',
  backfill_without_report: 'No later approved report confirms this deletion, so it needs a bureau letter.',
};

/** Stored reasons arrive as plain text, so an unknown one has no text. */
export function textFor(map: Record<string, string>, key: string | null): string | undefined {
  return key !== null && Object.hasOwn(map, key) ? map[key] : undefined;
}

const ITEM_TYPES_DISAGREE_WITH_CHOICES = 'This account has items of different types at this bureau. Choose the one that sets the price.';

function reviewReasonText(key: string | null, hasChoices: boolean): string | undefined {
  if (key === 'item_types_disagree' && hasChoices) return ITEM_TYPES_DISAGREE_WITH_CHOICES;
  return textFor(REVIEW_REASON_TEXT, key);
}

function backfillSpecificText(key: string | null, hasChoices: boolean): string | undefined {
  if (key === 'item_types_disagree' && hasChoices) return ITEM_TYPES_DISAGREE_WITH_CHOICES;
  return textFor(BACKFILL_SPECIFIC_TEXT, key);
}

const CORRECTION_FIELD_LABEL: Record<string, string> = {
  account_number: 'Account number',
  creditor_name: 'Creditor name',
  original_creditor: 'Original creditor',
  date_opened: 'Date opened',
};

export interface CorrectionEvidence { field: string; original: string | null; corrected: string | null; reason: string | null }

/** Staff corrections to matching fields. Matching used the original values; these are shown as evidence only. */
export function correctionsOf(charge: Charge): CorrectionEvidence[] {
  const list = charge.matchSignals?.corrections;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    const record = asRecord(entry);
    if (!record || typeof record.field !== 'string') return [];
    const text = (value: unknown) => (typeof value === 'string' ? value : null);
    return [{ field: record.field, original: text(record.original), corrected: text(record.corrected), reason: text(record.reason) }];
  });
}

export function correctionLine(correction: CorrectionEvidence): string {
  const label = CORRECTION_FIELD_LABEL[correction.field] ?? correction.field;
  const line = `Corrected by staff: ${label} ${correction.original ?? '(blank)'} → ${correction.corrected ?? '(blank)'}`;
  return correction.reason ? `${line} (${correction.reason})` : line;
}

const SIGNAL_TEXT = {
  digits: { agree: 'Account digits match', disagree: 'Account digits differ', unavailable: 'Account digits unavailable', insufficient: 'Account digits unavailable' } as Record<string, string>,
  creditor: { agree: 'Creditor name matches', disagree: 'Creditor name differs' } as Record<string, string>,
  dateOpened: { agree: 'Date opened matches', disagree: 'Date opened differs', unavailable: 'Date opened unavailable' } as Record<string, string>,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function reviewReasonOf(charge: Charge): string | null {
  const signals = charge.matchSignals;
  const reason = signals?.reviewReason ?? signals?.reason;
  return typeof reason === 'string' ? reason : null;
}

/**
 * The other questions on a charge: the reason kept beside the first one, and what the matching itself said, such as a
 * possible transfer. A backfilled charge shows one of them through specificReasonOf instead.
 */
export function furtherReasonsOf(charge: Charge): string[] {
  const signals = charge.matchSignals;
  if (!signals) return [];
  const shown = [reviewReasonOf(charge), specificReasonOf(charge)];
  const others = [signals.priorReviewReason, signals.reason].filter((reason): reason is string => typeof reason === 'string');
  return [...new Set(others)].filter((reason) => !shown.includes(reason));
}

/** Why a backfilled charge needs a closer look, beyond the fact that it is a past deletion. */
export function specificReasonOf(charge: Charge): string | null {
  const signals = charge.matchSignals;
  if (!signals || signals.source !== 'backfill') return null;
  const prior = signals.priorReviewReason ?? signals.reason;
  return typeof prior === 'string' && prior !== 'backfill_without_report' ? prior : null;
}

export function legacyInvoiceNumbersOf(charge: Charge): string[] {
  const numbers = charge.matchSignals?.legacyInvoiceNumbers;
  return Array.isArray(numbers) ? numbers.filter((value): value is string => typeof value === 'string') : [];
}

export const LEGACY_INVOICE_NOTICE = 'Engagement also has legacy invoices: check before billing';

/** A bureau-letter charge with no document on file cannot be verified. */
export function lacksProof(charge: Charge): boolean {
  return charge.proofKind === 'bureau_letter' && !charge.proofDocumentName;
}

export const BACKFILL_SPECIFIC_TEXT: Record<BackfillDetailReason, string> = {
  possible_transfer: 'Debt may have been transferred to another collector, not deleted',
  no_tradeline_identity: 'Could not identify this account',
  weak_candidate: 'Something similar is still on the report',
  pre_terms_dispute: 'Sent before the current fee terms, or by the date of an older invoice',
  not_negative_at_bureau: 'Not negative at this bureau',
  item_types_disagree: 'Items of different types, so the price needs checking',
  joined_without_key: 'May not be the disputed account; the report does not group its rows',
  manual_item: 'Added by hand, with no parsed account to match',
};

export function isProofReportRejected(charge: Charge): boolean {
  return charge.matchSignals?.proofReportRejected === true;
}

/** The match signals shown to staff. Account numbers are never part of this. */
export function signalLines(charge: Charge): string[] {
  const top = charge.matchSignals;
  const detail = asRecord(top?.signals) ?? asRecord(asRecord(top?.classification)?.signals);
  if (!detail) return [];
  const lines: string[] = [];
  const pick = (map: Record<string, string>, value: unknown) => (typeof value === 'string' ? map[value] : undefined);
  const digits = detail.digits;
  const digitText = typeof digits === 'string' ? SIGNAL_TEXT.digits[digits] : undefined;
  if (digitText) lines.push(digitText);
  const creditor = pick(SIGNAL_TEXT.creditor, detail.creditor);
  if (creditor) lines.push(creditor);
  const opened = pick(SIGNAL_TEXT.dateOpened, detail.dateOpened);
  if (opened) lines.push(opened);
  if (detail.balanceWithin10Percent === true) lines.push('Balance within 10%');
  if (detail.balanceWithin10Percent === false) lines.push('Balance differs by more than 10%');
  return lines;
}

const CHARGE_STATUS_LABEL: Record<string, string> = {
  detected: 'Detected',
  needs_review: 'Needs review',
  verified: 'Verified',
  invoiced: 'Invoiced',
  waived: 'Waived',
  rejected: 'Rejected',
  reversed: 'Reversed',
};

export function DeletionEvidenceDialog({ clientId, charge, reports, invoices, refunds, onClose, onChanged }: {
  clientId: string;
  charge: Charge;
  reports: ReportRef[];
  invoices: InvoiceRef[];
  refunds: RefundRef[];
  onClose: () => void;
  onChanged: () => void | Promise<void>;
}) {
  const [acknowledged, setAcknowledged] = React.useState(false);
  const [chosenItemType, setChosenItemType] = React.useState<NegativeItemType | null>(null);
  const [possibleDuplicates, setPossibleDuplicates] = React.useState<PossibleDuplicateCharge[] | null>(null);
  const [confirmedDifferentAccount, setConfirmedDifferentAccount] = React.useState(false);
  const [rejecting, setRejecting] = React.useState(false);
  const [dismissing, setDismissing] = React.useState(false);
  const [reason, setReason] = React.useState('');
  const [refundId, setRefundId] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [voidInvoiceId, setVoidInvoiceId] = React.useState<string | null>(null);

  React.useEffect(() => {
    setAcknowledged(false);
    setChosenItemType(null);
    setPossibleDuplicates(null);
    setConfirmedDifferentAccount(false);
    setRejecting(false);
    setDismissing(false);
    setReason('');
    setRefundId('');
    setError(null);
    setVoidInvoiceId(null);
  }, [charge.id]);

  const reportDate = (id: string | null) => {
    const found = id ? reports.find((report) => report.id === id) : undefined;
    return found?.report_date ? formatDate(found.report_date) : 'date unknown';
  };
  const reviewable = charge.status === 'detected' || charge.status === 'needs_review';
  const choices = charge.typeChoices && charge.typeChoices.length >= 2 ? charge.typeChoices : null;
  const needsTypeChoice = reviewable && choices !== null;
  const selectedChoice = needsTypeChoice && chosenItemType
    ? choices.find((choice) => choice.itemType === chosenItemType) ?? null
    : null;
  const duplicateCheckRequired = possibleDuplicates !== null;
  const reasonKey = reviewReasonOf(charge);
  const specificReasonKey = specificReasonOf(charge);
  const rejectedProof = isProofReportRejected(charge);
  const flagged = isOpenReinsertionFlag(charge);
  const signals = signalLines(charge);
  const corrections = correctionsOf(charge);

  const submit = async (request: () => Promise<
    | { ok: true; message: string }
    | { ok: false; message: string; refresh: boolean; voidInvoiceId?: string; possibleDuplicates?: PossibleDuplicateCharge[] }
  >) => {
    setBusy(true);
    setError(null);
    setVoidInvoiceId(null);
    try {
      const outcome = await request();
      if (!outcome.ok) {
        setError(outcome.message);
        setVoidInvoiceId(outcome.voidInvoiceId ?? null);
        if (outcome.possibleDuplicates !== undefined) {
          setPossibleDuplicates(outcome.possibleDuplicates);
          setConfirmedDifferentAccount(false);
        } else if (outcome.refresh) {
          setPossibleDuplicates(null);
          setConfirmedDifferentAccount(false);
          setChosenItemType(null);
        }
        if (outcome.refresh) await onChanged();
        return;
      }
      toast.success(outcome.message);
      await onChanged();
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const verify = () => submit(async () => {
    const result = await reviewCharge(charge.id, {
      clientId,
      action: 'verify',
      acknowledgedFlag: acknowledged,
      ...(selectedChoice ? { chosenItemType: selectedChoice.itemType } : {}),
      ...(confirmedDifferentAccount && possibleDuplicates ? { confirmedDifferentFrom: possibleDuplicates.map((dup) => dup.id) } : {}),
    });
    if (!result.ok) {
      return {
        ok: false,
        message: describeError(result.body),
        refresh: ['STATUS_CHANGED', 'INVALID_TRANSITION', 'ITEM_TYPE_NOT_ALLOWED', 'ITEM_TYPE_REQUIRED'].includes(result.body.code ?? ''),
        possibleDuplicates: result.body.code === 'POSSIBLE_DUPLICATE_CHARGE' ? (result.body.possible_duplicates ?? []) : undefined,
      };
    }
    if (result.data.draft_error) toast.warning('Deletion verified, but the round invoice could not be drafted automatically. Use "Bill round" to try again.');
    return { ok: true, message: result.data.draft_invoice_id ? 'Deletion verified and the round invoice draft is ready' : 'Deletion verified' };
  });

  const reject = () => submit(async () => {
    const result = await reviewCharge(charge.id, { clientId, action: 'reject', reason: reason.trim() });
    if (!result.ok) return { ok: false, message: describeError(result.body), refresh: ['STATUS_CHANGED', 'INVALID_TRANSITION'].includes(result.body.code ?? '') };
    return { ok: true, message: 'Deletion rejected' };
  });

  const resolve = (action: 'confirm' | 'dismiss' | 'settle_by_refund') => submit(async () => {
    const result = await resolveReinsertion(charge.id, {
      clientId,
      action,
      ...(action === 'dismiss' ? { reason: reason.trim() } : {}),
      ...(action === 'settle_by_refund' ? { refundPaymentId: refundId } : {}),
    });
    if (!result.ok) {
      return {
        ok: false,
        message: describeError(result.body),
        refresh: result.body.code === 'NOT_FLAGGED',
        voidInvoiceId: result.body.code === 'INVOICE_UNPAID_VOID_FIRST' ? result.body.invoice_id : undefined,
      };
    }
    return { ok: true, message: action === 'confirm' ? 'Reinsertion confirmed' : action === 'dismiss' ? 'Reinsertion flag dismissed' : 'Credit settled by refund' };
  });

  const voidInvoice = voidInvoiceId ? invoices.find((candidate) => candidate.id === voidInvoiceId) : undefined;
  const canSettle = hasOpenCredit(charge);
  const pendingTypeChoice = needsTypeChoice && !selectedChoice;
  const shownType = selectedChoice ? selectedChoice.itemType : charge.itemType;
  const shownAmountCents = selectedChoice ? selectedChoice.amountCents : charge.amountCents;
  const dialogTitle = pendingTypeChoice
    ? `${charge.creditorName}, ${bureauName(charge.bureau)}`
    : `${charge.creditorName}, ${ITEM_TYPE_LABEL[shownType]}, ${bureauName(charge.bureau)}`;
  const dialogDescription = pendingTypeChoice
    ? `Round ${charge.disputeRound} · Type and price to be chosen · ${charge.accountNumberMasked ?? 'No account number'}`
    : `Round ${charge.disputeRound} · ${formatCurrency(shownAmountCents)} · ${charge.accountNumberMasked ?? 'No account number'}`;
  const firstWarning = charge.status === 'needs_review' && reasonKey && reasonKey !== 'proof_report_rejected'
    ? reviewReasonText(reasonKey, choices !== null)
    : undefined;
  const furtherWarnings = charge.status === 'needs_review'
    ? furtherReasonsOf(charge).map((reason) => reviewReasonText(reason, choices !== null)).filter((text) => text !== undefined)
    : [];
  const specificWarning = charge.status === 'needs_review' && specificReasonKey
    ? backfillSpecificText(specificReasonKey, choices !== null)
    : undefined;

  return (
    <Dialog
      size="lg"
      title={dialogTitle}
      description={dialogDescription}
      onClose={onClose}
    >
      {rejectedProof && (
        <Warning>Proof report rejected. The report this deletion was based on was rejected in parser review, so the deletion may not be real.</Warning>
      )}
      {firstWarning && <Warning>{firstWarning}</Warning>}
      {furtherWarnings.map((text) => <Warning key={text}>{text}</Warning>)}
      {specificWarning && <Warning>{specificWarning}</Warning>}
      {charge.matchSignalsUnreadable && (
        <Warning>The match evidence for this deletion cannot be read, so it cannot be verified. Reject it, or have the record repaired first.</Warning>
      )}
      {legacyInvoiceNumbersOf(charge).length > 0 && (
        <Warning>{LEGACY_INVOICE_NOTICE} ({legacyInvoiceNumbersOf(charge).join(', ')}).</Warning>
      )}
      {reviewable && lacksProof(charge) && (
        <Warning>No proof on file — reject this and upload the bureau letter.</Warning>
      )}
      {flagged && (
        <Warning>This item is back on {bureauName(charge.bureau)} (report {reportDate(charge.reinsertionReportId ?? null)}). Confirm it to reverse the charge, or dismiss the flag if the report is wrong.</Warning>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <section aria-label="Before" className="rounded-md bg-muted/40 p-3 space-y-1 text-sm">
          <h3 className="font-semibold">Before</h3>
          <p className="text-muted-foreground">Report dated {reportDate(charge.baselineReportId)}</p>
          <p>{charge.creditorName}</p>
          <p>{charge.accountNumberMasked ?? 'No account number'}</p>
          <p>{pendingTypeChoice ? `Type and price to be chosen (${bureauName(charge.bureau)})` : `${ITEM_TYPE_LABEL[shownType]} on ${bureauName(charge.bureau)}`}</p>
          {corrections.length > 0 && (
            <ul className="space-y-1 text-muted-foreground" aria-label="Staff corrections">
              {corrections.map((correction) => <li key={correction.field}>{correctionLine(correction)}</li>)}
            </ul>
          )}
        </section>
        <section aria-label="After" className="rounded-md bg-muted/40 p-3 space-y-1 text-sm">
          <h3 className="font-semibold">After</h3>
          {charge.proofKind === 'bureau_letter' ? (
            <p>{charge.proofDocumentName ? `Bureau letter: ${charge.proofDocumentName}` : 'No proof on file'}</p>
          ) : (
            <>
              <p className="text-muted-foreground">Report dated {reportDate(charge.proofReportId)}</p>
              {charge.matchSignalsUnreadable ? <p>Match evidence unavailable</p> : charge.matchSignals?.kind === 'gone' ? <p>Not found on this report</p> : <p>A possible match was found on this report</p>}
            </>
          )}
          {signals.length > 0 && (
            <ul className="list-disc pl-5 text-muted-foreground" aria-label="Match signals">
              {signals.map((line) => <li key={line}>{line}</li>)}
            </ul>
          )}
        </section>
      </div>

      {needsTypeChoice && !rejecting && (
        <fieldset disabled={busy} className="space-y-2 rounded-md border border-border bg-muted/40 p-3 text-sm">
          <legend className="px-1 font-medium text-foreground">Which type sets the price?</legend>
          <div className="space-y-2">
            {choices.map((choice) => (
              <label key={choice.itemType} className="flex min-h-10 cursor-pointer items-center gap-2 rounded-md px-2 py-1 hover:bg-muted/60">
                <input
                  type="radio"
                  name={`charge-type-${charge.id}`}
                  value={choice.itemType}
                  checked={chosenItemType === choice.itemType}
                  onChange={() => setChosenItemType(choice.itemType)}
                  className="h-4 w-4 shrink-0"
                />
                <span className="min-w-0 break-words">{`${ITEM_TYPE_LABEL[choice.itemType]}, ${formatCurrency(choice.amountCents)}`}</span>
              </label>
            ))}
          </div>
        </fieldset>
      )}

      {reviewable && !rejecting && (
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} />
          <span>I checked this and the item is deleted</span>
        </label>
      )}

      {reviewable && !rejecting && duplicateCheckRequired && (
        <div className="space-y-3 rounded-md border border-warning/30 bg-warning/10 p-3 text-sm">
          {possibleDuplicates.length > 0 && (
            <ul className="space-y-1 text-foreground" aria-label="Existing matching charges">
              {possibleDuplicates.map((dup) => (
                <li key={dup.id}>
                  <span className="font-medium">{dup.creditor_name}</span>
                  {' · '}
                  <span className="font-mono text-xs">{dup.account_number_masked ?? 'No account number'}</span>
                  {' · '}
                  Round {dup.round}
                  {' · '}
                  {CHARGE_STATUS_LABEL[dup.status] ?? dup.status}
                  {' · '}
                  Detected {formatDate(dup.detected_at)}
                </li>
              ))}
            </ul>
          )}
          <label className="flex items-start gap-2 text-sm text-foreground">
            <input
              type="checkbox"
              className="mt-1"
              checked={confirmedDifferentAccount}
              onChange={(event) => setConfirmedDifferentAccount(event.target.checked)}
            />
            <span>This is a different account</span>
          </label>
        </div>
      )}

      {(rejecting || dismissing) && (
        <div className="space-y-1">
          <label htmlFor="evidence-reason" className="text-sm font-medium">{rejecting ? 'Why is this not a deletion?' : 'Why is the report wrong?'}</label>
          <Textarea id="evidence-reason" value={reason} onChange={(event) => setReason(event.target.value)} />
        </div>
      )}

      {canSettle && (
        <div className="space-y-1">
          <label htmlFor="settle-refund" className="text-sm font-medium">Settle this credit with a recorded refund</label>
          <select id="settle-refund" className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm" value={refundId} onChange={(event) => setRefundId(event.target.value)}>
            <option value="">Choose a refund</option>
            {refunds.map((refund) => {
              const invoice = invoices.find((candidate) => candidate.id === refund.invoice_id);
              return <option key={refund.id} value={refund.id}>{formatCurrency(refund.amount_cents)} · {invoice?.invoice_number ?? 'invoice'} · {formatDate(refund.received_at)}</option>;
            })}
          </select>
        </div>
      )}

      {error && (
        <div role="alert" className="text-sm text-destructive space-y-1">
          <p>{error}</p>
          {voidInvoiceId && (
            <p>
              <a className="underline" href={`#invoice-${voidInvoiceId}`} onClick={onClose}>
                Void invoice {voidInvoice?.invoice_number ?? 'first'}
              </a>{' '}first, then confirm again.
            </p>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-2 pt-2">
        <Button variant="outline" onClick={onClose}>Close</Button>
        {reviewable && !rejecting && (
          <>
            <Button variant="outline" className="text-destructive" disabled={busy} onClick={() => { setRejecting(true); setError(null); }}>Reject</Button>
            <Button
              onClick={verify}
              disabled={busy || !acknowledged || charge.matchSignalsUnreadable || lacksProof(charge) || pendingTypeChoice || (duplicateCheckRequired && !confirmedDifferentAccount)}
            >
              {busy && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
              Verify deletion
            </Button>
          </>
        )}
        {reviewable && rejecting && (
          <Button variant="destructive" onClick={reject} disabled={busy || !reason.trim()}>
            {busy && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
            Confirm rejection
          </Button>
        )}
        {flagged && !dismissing && (
          <>
            <Button onClick={() => resolve('confirm')} disabled={busy}>
              {busy && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
              Confirm reinsertion
            </Button>
            <Button variant="outline" onClick={() => { setDismissing(true); setError(null); }}>Dismiss</Button>
          </>
        )}
        {flagged && dismissing && (
          <Button variant="destructive" onClick={() => resolve('dismiss')} disabled={busy || !reason.trim()}>
            {busy && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
            Confirm dismissal
          </Button>
        )}
        {canSettle && (
          <Button onClick={() => resolve('settle_by_refund')} disabled={busy || !refundId}>
            {busy && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
            Settle by refund
          </Button>
        )}
      </div>
    </Dialog>
  );
}

function Warning({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex gap-2 rounded-md border border-warning/30 bg-warning/10 p-3 text-sm text-warning">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <p>{children}</p>
    </div>
  );
}
