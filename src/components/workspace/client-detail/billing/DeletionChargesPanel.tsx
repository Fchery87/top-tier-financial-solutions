'use client';

import * as React from 'react';
import { AlertTriangle, FileUp, History, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { formatCurrency, formatDate } from '@/lib/format';
import type { ReviewReason } from '@/lib/deletion-review-reasons';
import { ITEM_TYPE_LABEL } from '@/lib/fee-terms';
import { bureauName } from '@/lib/item-timeline';
import { cn } from '@/lib/utils';
import { BureauLetterUploadDialog } from './BureauLetterUploadDialog';
import { BACKFILL_SPECIFIC_TEXT, DeletionEvidenceDialog, furtherReasonsOf, isProofReportRejected, LEGACY_INVOICE_NOTICE, legacyInvoiceNumbersOf, reviewReasonOf, specificReasonOf, textFor, type InvoiceRef, type RefundRef, type ReportRef } from './DeletionEvidenceDialog';
import { hasOpenCredit, isOpenReinsertionFlag } from './flags';
import { backfillDeletions, describeError, detectDeletions, type Charge } from './api';

const TABS = [
  { id: 'needs_review', label: 'Needs review' },
  { id: 'detected', label: 'Detected' },
  { id: 'verified', label: 'Verified' },
  { id: 'invoiced', label: 'Invoiced' },
  { id: 'reversed', label: 'Reversed' },
] as const;
type TabId = (typeof TABS)[number]['id'];

const REVIEW_REASON_LABEL: Record<ReviewReason, string> = {
  possible_transfer: 'May be sold or transferred',
  weak_candidate: 'Something similar is still on the report',
  no_tradeline_identity: 'No date opened',
  pre_terms_dispute: 'Sent before the fee terms, or by the date of an older invoice',
  not_negative_at_bureau: 'Not negative at this bureau',
  item_types_disagree: 'Check the price',
  manual_item: 'Added by hand',
  joined_without_key: 'Check it is the same account',
  other_letter_unreadable: 'Check for a later letter',
  letter_contradicted_by_report: 'A newer report still shows it',
  proof_report_rejected: 'Proof report rejected',
  backfill: 'Past deletion, check before billing',
  backfill_without_report: 'No report after the response; needs a bureau letter',
};

const BACKFILL_SKIP_LABEL: Record<string, string> = {
  no_response_date: 'no response date recorded',
  covered_by_legacy_invoice: 'already billed on a legacy invoice',
  not_a_checkable_item: 'not a checkable disputed item',
  removed_by_earlier_letter: 'an earlier letter had already removed the account',
  several_items_without_report: 'the letter covered several accounts or bureaus; needs a newer report or a bureau letter',
  fee_terms_not_locked: 'fee terms not locked',
  still_present: 'still on the newer report',
  already_charged: 'already has a charge',
  bureau_not_covered: 'the report does not cover that bureau',
  report_not_approved: 'report not approved',
  proof_report_not_approved: 'report no longer approved',
  engagement_cancelled: 'the client cancelled',
  proof_report_undated: 'report has no date',
  baseline_undated: 'original report has no date',
  dispute_not_sent: 'dispute was never sent',
  missing_send_date: 'dispute has no recorded send date',
  proof_not_newer: 'report is not newer than the dispute',
  superseded_by_newer_report: 'a newer report decides it',
  baseline_row_not_found: 'original account not found',
  billing_evidence_unreadable: 'saved account details could not be read',
  baseline_report_under_review: 'original report is awaiting review',
};

export function summarizeBackfill(result: { created: number; skipped: Array<{ reason: string }> }): string {
  const found = result.created > 0
    ? `${result.created} past ${result.created === 1 ? 'deletion' : 'deletions'} added for review.`
    : 'No past deletions to add.';
  if (result.skipped.length === 0) return found;
  const counts = new Map<string, number>();
  for (const item of result.skipped) counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
  const detail = [...counts].map(([reason, count]) => `${count} ${BACKFILL_SKIP_LABEL[reason] ?? 'could not be checked'}`).join(', ');
  return `${found} Skipped ${result.skipped.length}: ${detail}.`;
}

export function DeletionChargesPanel({ clientId, engagementId, charges, reports = [], invoices = [], refunds = [], feeTermsLocked = true, onChanged }: {
  clientId: string;
  engagementId?: string;
  charges: Charge[];
  reports?: ReportRef[];
  invoices?: InvoiceRef[];
  refunds?: RefundRef[];
  feeTermsLocked?: boolean;
  onChanged: () => void | Promise<void>;
}) {
  const [tab, setTab] = React.useState<TabId>('detected');
  const [reviewing, setReviewing] = React.useState<string | null>(null);
  const [uploading, setUploading] = React.useState(false);
  const [rechecking, setRechecking] = React.useState(false);
  const [backfilling, setBackfilling] = React.useState(false);
  const [backfillSummary, setBackfillSummary] = React.useState<string | null>(null);

  const byTab = (id: TabId) => charges.filter((charge) => charge.status === id);
  const flagged = charges.filter(isOpenReinsertionFlag);
  const rows = byTab(tab);
  const reviewCount = byTab('needs_review').length;
  const active = charges.find((charge) => charge.id === reviewing) ?? null;

  const newestReport = [...reports]
    .filter((report) => report.report_date)
    .sort((a, b) => (b.report_date ?? '').localeCompare(a.report_date ?? ''))[0];

  const undated = reports.filter((report) => !report.report_date).length;
  const recheckNote = !reports.length ? 'Upload a credit report to check for deletions.'
    : !newestReport ? 'No report has a report date, so none can be checked. Upload a newer report with its date, or delete one and upload it again with its date (a report that a charge or dispute cites cannot be deleted).'
      : undated ? `${undated} ${undated === 1 ? 'report has' : 'reports have'} no report date and ${undated === 1 ? 'is' : 'are'} not checked for deletions.`
        : null;

  const recheck = async () => {
    if (!engagementId || !newestReport) return;
    setRechecking(true);
    try {
      const result = await detectDeletions(clientId, engagementId, newestReport.id);
      if (!result.ok) return void toast.error(describeError(result.body));
      toast.success(result.data.created > 0 ? `${result.data.created} new ${result.data.created === 1 ? 'deletion' : 'deletions'} found` : 'No new deletions found');
      await onChanged();
    } finally {
      setRechecking(false);
    }
  };

  const backfill = async () => {
    if (!engagementId) return;
    setBackfilling(true);
    setBackfillSummary(null);
    try {
      const result = await backfillDeletions(clientId, engagementId);
      if (!result.ok) return void toast.error(describeError(result.body));
      setBackfillSummary(summarizeBackfill(result.data));
      if (result.data.created > 0) setTab('needs_review');
      await onChanged();
    } finally {
      setBackfilling(false);
    }
  };

  return (
    <Card className="bg-card border border-border">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div>
          <CardTitle className="flex items-center gap-2 text-sm font-semibold">
            <Trash2 className="h-4 w-4 text-secondary" />
            Deletions
          </CardTitle>
          <CardDescription>Items removed from a bureau report. Verify each one before it is billed.</CardDescription>
        </div>
        {engagementId && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => setUploading(true)}>
              <FileUp className="w-4 h-4 mr-2" />
              Upload bureau letter
            </Button>
            <Button size="sm" variant="outline" onClick={recheck} disabled={rechecking || !newestReport} aria-describedby={recheckNote ? `recheck-note-${engagementId}` : undefined}>
              {rechecking ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <RefreshCw className="w-4 h-4 mr-2" />}
              Re-check latest report
            </Button>
            <Button size="sm" variant="outline" onClick={backfill} disabled={backfilling}>
              {backfilling ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <History className="w-4 h-4 mr-2" />}
              Review past deletions
            </Button>
          </div>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        {engagementId && recheckNote && <p id={`recheck-note-${engagementId}`} className="text-xs text-muted-foreground">{recheckNote}</p>}
        {!feeTermsLocked && (
          <Notice>Fee terms are not locked for this engagement. Deletions can&apos;t be priced until the agreement is signed.</Notice>
        )}

        {backfillSummary && (
          <p role="status" className="rounded-md border border-border bg-muted/40 p-3 text-sm">{backfillSummary}</p>
        )}

        {flagged.length > 0 && (
          <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 space-y-2" aria-label="Reinsertion flags">
            <p className="text-sm font-medium text-destructive">
              {flagged.length} {flagged.length === 1 ? 'item is' : 'items are'} back on a bureau report. Confirm or dismiss each one.
            </p>
            <ul className="space-y-1">
              {flagged.map((charge) => (
                <li key={charge.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span>{charge.creditorName}, {bureauName(charge.bureau)} <Badge variant="danger">Reinsertion flagged</Badge></span>
                  <Button size="sm" variant="outline" onClick={() => setReviewing(charge.id)} aria-label={`Review ${charge.creditorName}`}>Review</Button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {reviewCount > 0 && tab !== 'needs_review' && (
          <Notice>
            {reviewCount} {reviewCount === 1 ? 'deletion needs' : 'deletions need'} a closer look before billing.{' '}
            <button type="button" className="underline" onClick={() => setTab('needs_review')}>Show {reviewCount === 1 ? 'it' : 'them'}</button>
          </Notice>
        )}

        <div role="tablist" aria-label="Deletion status" className="flex gap-4 overflow-x-auto border-b border-border">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              onClick={() => setTab(item.id)}
              className={cn('whitespace-nowrap pb-2 text-[13px] font-medium border-b-2', tab === item.id ? 'border-secondary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground')}
            >
              {item.label} ({byTab(item.id).length})
            </button>
          ))}
        </div>

        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground text-center py-4">Nothing here.</p>
        ) : (
          <ul className="divide-y divide-border" role="tabpanel">
            {rows.map((charge) => (
              <ChargeRow key={charge.id} charge={charge} onReview={() => setReviewing(charge.id)} />
            ))}
          </ul>
        )}
      </CardContent>

      {active && (
        <DeletionEvidenceDialog
          key={active.id}
          clientId={clientId}
          charge={active}
          reports={reports}
          invoices={invoices}
          refunds={refunds}
          onClose={() => setReviewing(null)}
          onChanged={onChanged}
        />
      )}
      {uploading && engagementId && (
        <BureauLetterUploadDialog clientId={clientId} engagementId={engagementId} onClose={() => setUploading(false)} onChanged={onChanged} />
      )}
    </Card>
  );
}

// These explanations are longer than a phone is wide.
const WRAPPING_BADGE = 'h-auto max-w-full shrink whitespace-normal text-left';

function ChargeRow({ charge, onReview }: { charge: Charge; onReview: () => void }) {
  const reviewable = charge.status === 'detected' || charge.status === 'needs_review';
  const pendingTypeChoice = reviewable && (charge.typeChoices?.length ?? 0) >= 2;
  const rejectedProof = isProofReportRejected(charge);
  const reasonLabels = charge.status === 'needs_review'
    ? [
      // A rejected proof report has its own badge.
      ...[reviewReasonOf(charge), ...furtherReasonsOf(charge)].filter((reason) => !(rejectedProof && reason === 'proof_report_rejected')).map((reason) => textFor(REVIEW_REASON_LABEL, reason)),
      textFor(BACKFILL_SPECIFIC_TEXT, specificReasonOf(charge)),
    ].filter((label) => label !== undefined)
    : [];
  return (
    <li className="flex flex-wrap items-start justify-between gap-2 py-3 text-sm">
      <div className="min-w-0 space-y-1">
        <p className="font-medium break-words">
          {charge.creditorName}
          {charge.accountNumberMasked && <span className="ml-2 font-mono text-xs text-muted-foreground">{charge.accountNumberMasked}</span>}
        </p>
        <p className="text-muted-foreground">
          {pendingTypeChoice
            ? `${bureauName(charge.bureau)} · Round ${charge.disputeRound} · Type and price to be chosen`
            : `${ITEM_TYPE_LABEL[charge.itemType]} · ${bureauName(charge.bureau)} · Round ${charge.disputeRound} · ${formatCurrency(charge.amountCents)}`}
        </p>
        <div className="flex flex-wrap gap-1">
          {charge.matchSignalsUnreadable && <Badge variant="danger">Match evidence unavailable</Badge>}
          {rejectedProof && <Badge variant="danger">Proof report rejected</Badge>}
          {reasonLabels.map((label) => <Badge key={label} variant="warning" className={WRAPPING_BADGE}>{label}</Badge>)}
          {legacyInvoiceNumbersOf(charge).length > 0 && <Badge variant="warning" className={WRAPPING_BADGE}>{LEGACY_INVOICE_NOTICE}</Badge>}
          {isOpenReinsertionFlag(charge) && <Badge variant="danger">Reinsertion flagged {formatDate(charge.reinsertionFlaggedAt)}</Badge>}
        </div>
      </div>
      {reviewable && (
        <Button size="sm" variant="outline" onClick={onReview} aria-label={`Review ${charge.creditorName}`}>Review</Button>
      )}
      {hasOpenCredit(charge) && (
        <Button size="sm" variant="outline" onClick={onReview} aria-label={`Settle credit for ${charge.creditorName}`}>Settle credit</Button>
      )}
    </li>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex gap-2 rounded-md border border-warning/30 bg-warning/10 p-3 text-sm text-warning">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <p>{children}</p>
    </div>
  );
}
