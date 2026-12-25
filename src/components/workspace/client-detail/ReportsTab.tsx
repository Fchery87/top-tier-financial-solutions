'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import {
  FileText,
  Upload,
  Loader2,
  Play,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { StatusBadge } from '@/components/workspace/StatusBadge';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { toast } from 'sonner';
import type { CreditReport } from './types';
import { formatDate } from './types';
import { Dialog } from './billing/Dialog';
import { describeError, reviewParse } from './billing/api';
import { AuditReportsPanel } from './AuditReportsPanel';
import { AUDIT_REPORT_SAVED_EVENT, OPEN_REPORT_UPLOAD_EVENT } from './events';
import { BureauGridSection, type ReportGrid } from './report-grid/BureauGridSection';
import type { GridAction, GridActionKind } from './report-grid/types';
import { CorrectionDialog } from './CorrectionDialog';
import { ManualItemDialog } from './ManualItemDialog';
import { NotDisputingDialog } from './NotDisputingDialog';
import { DisputeThisPanel, type EvidenceDocumentOption } from './DisputeThisPanel';
import { NextRoundTray } from './NextRoundTray';
import type { GridComparison } from '@/lib/report-comparison';
import type { NextRoundSummary } from '@/lib/next-round';

interface ReportsTabProps {
  clientId: string;
  creditReports: CreditReport[];
  /** The bureau grid for the selected report (?report=), or null when no completed report exists. */
  grid: ReportGrid | null;
  /** "Compare with previous" for the selected report, loaded when the page has ?compare=1. */
  comparison?: GridComparison | null;
  compare?: boolean;
  /** The draft round that adds from the selected report go into (the tray), or null. */
  nextRound?: NextRoundSummary | null;
  /** The client's accepted documents, offered as evidence in "Dispute this". */
  evidenceDocuments?: EvidenceDocumentOption[];
}

/** Row actions this tab handles. */
const GRID_ACTIONS: readonly GridActionKind[] = ['dispute', 'correct', 'not_disputing'];
const NO_DOCUMENTS: EvidenceDocumentOption[] = [];

const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

function approvalSummary({ file_name, review_counts }: CreditReport) {
  return review_counts
    ? `This approves ${counted(review_counts.accounts, 'account')} and ${counted(review_counts.items, 'negative item')} read from ${file_name}. Check them against the file first.`
    : `The account and item counts were not recorded for ${file_name}. Check the file before you approve.`;
}

export function ReportsTab({
  clientId,
  creditReports,
  grid,
  comparison,
  compare,
  nextRound = null,
  evidenceDocuments = NO_DOCUMENTS,
}: ReportsTabProps) {
  const router = useRouter();
  // The header saves audit drafts; it announces that so the saved-reports list reloads.
  const [auditReportsVersion, setAuditReportsVersion] = React.useState(0);
  React.useEffect(() => {
    const bump = () => setAuditReportsVersion((version) => version + 1);
    window.addEventListener(AUDIT_REPORT_SAVED_EVENT, bump);
    return () => window.removeEventListener(AUDIT_REPORT_SAVED_EVENT, bump);
  }, []);
  const onOpenUploadModal = () => window.dispatchEvent(new Event(OPEN_REPORT_UPLOAD_EVENT));
  const [gridAction, setGridAction] = React.useState<GridAction | null>(null);
  const closeGridAction = React.useCallback(() => setGridAction(null), []);
  const [reviewing, setReviewing] = React.useState<string | null>(null);
  const [pendingRejectReportId, setPendingRejectReportId] = React.useState<string | null>(null);
  const [rejectError, setRejectError] = React.useState<string | null>(null);
  const [approving, setApproving] = React.useState<CreditReport | null>(null);

  const handleReview = async (reportId: string, decision: 'approve' | 'reject') => {
    setReviewing(reportId);
    setRejectError(null);
    try {
      const result = await reviewParse(reportId, decision);
      if (!result.ok) {
        const message = describeError(result.body);
        if (decision === 'reject') setRejectError(message);
        else toast.error(message);
        return;
      }
      setPendingRejectReportId(null);
      if (result.data.billing_pending) {
        toast.error('Report approved. Billing checks are incomplete. Retry billing checks from this report.');
        router.refresh();
        return;
      }
      toast.success(decision === 'approve'
        ? 'Report approved. Deletions were checked.'
        : 'Report rejected. Charges that cite it were moved to review.');
      router.refresh();
    } finally {
      setReviewing(null);
    }
  };

  const [analyzing, setAnalyzing] = React.useState<string | null>(null);
  const [deleting, setDeleting] = React.useState<string | null>(null);
  const [pendingDeleteReportId, setPendingDeleteReportId] = React.useState<string | null>(null);

  const [savingAnnual, setSavingAnnual] = React.useState<string | null>(null);
  const handleAnnualDisclosure = async (reportId: string, isAnnualDisclosure: boolean) => {
    setSavingAnnual(reportId);
    try {
      const response = await fetch(`/api/workspace/credit-reports/${reportId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: clientId, is_annual_disclosure: isAnnualDisclosure }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string } | null;
        toast.error(body?.error || 'Failed to update the report');
        return;
      }
      router.refresh();
    } catch {
      toast.error('Failed to update the report');
    } finally {
      setSavingAnnual(null);
    }
  };

  const handleAnalyzeReport = async (reportId: string) => {
    setAnalyzing(reportId);
    try {
      const response = await fetch(`/api/workspace/credit-reports/${reportId}/parse`, { method: 'POST' });
      if (response.ok) {
        router.refresh();
      } else {
        const error = await response.json();
        toast.error(error.error || 'Analysis failed');
      }
    } catch (error) {
      console.error('Error analyzing report:', error);
      toast.error('Analysis failed');
    } finally {
      setAnalyzing(null);
    }
  };

  const confirmDeleteReport = async () => {
    if (!pendingDeleteReportId) return;
    setDeleting(pendingDeleteReportId);
    try {
      const response = await fetch(`/api/workspace/credit-reports/${pendingDeleteReportId}`, { method: 'DELETE' });
      if (response.ok) router.refresh();
    } catch (error) {
      console.error('Error deleting report:', error);
    } finally {
      setDeleting(null);
      setPendingDeleteReportId(null);
    }
  };

  return (
    <>
      <div className="space-y-6">
        <Card className="bg-card border border-border">
          <CardHeader>
            <CardTitle className="text-sm font-semibold">Credit Reports</CardTitle>
            <CardDescription>{creditReports.length} report(s) uploaded</CardDescription>
          </CardHeader>
          <CardContent>
            {creditReports.length === 0 ? (
              <div className="text-center py-8">
                <FileText className="w-12 h-12 mx-auto mb-4 text-muted-foreground/50" />
                <p className="text-sm text-muted-foreground">No credit reports uploaded yet.</p>
                <Button className="mt-4" onClick={onOpenUploadModal}>
                  <Upload className="w-4 h-4 mr-2" />
                  Upload First Report
                </Button>
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-xs text-muted-foreground">
                  Turning &ldquo;Free annual disclosure&rdquo; on moves sent, unanswered disputes with an item on the report to
                  the 45-day deadline (day 50 before automatic escalation). Turning it off changes no dispute dates. Older
                  combined letters that did not record their items keep 30 days. Re-analyzing an AnnualCreditReport.com file
                  turns it back on and moves those deadlines again.
                </p>
                {creditReports.map((report) => (
                  <div key={report.id} className="p-4 rounded-lg bg-muted/50 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <FileText className="w-5 h-5 text-muted-foreground flex-shrink-0" />
                        <div className="min-w-0">
                          <p className="text-sm font-medium truncate">{report.file_name}</p>
                          <p className="text-xs text-muted-foreground">
                            {report.bureau?.toUpperCase() || 'Combined'} • {formatDate(report.uploaded_at)}
                          </p>
                        </div>
                      </div>
                      <div className="flex flex-col items-end gap-1">
                        <StatusBadge status={report.parse_status} variant={report.parse_status === 'completed' ? 'success' : report.parse_status === 'failed' ? 'danger' : 'warning'} />
                        {report.parse_status === 'completed' && report.parser_review_status && (
                          <StatusBadge
                            status={report.parser_review_status}
                            variant={report.parser_review_status === 'approved' ? 'success' : report.parser_review_status === 'rejected' ? 'danger' : 'warning'}
                          />
                        )}
                      </div>
                    </div>
                    <label className="flex items-center gap-2 pl-8 text-xs">
                      <input
                        type="checkbox"
                        className="h-4 w-4 accent-secondary"
                        aria-label={`Free annual disclosure (${report.file_name})`}
                        checked={report.is_annual_disclosure ?? false}
                        disabled={savingAnnual === report.id}
                        onChange={(event) => void handleAnnualDisclosure(report.id, event.target.checked)}
                      />
                      Free annual disclosure (45-day clock)
                    </label>
                    {(report.billing_waits_on ?? []).map((held, index) => (
                      <p key={`${held.file_name}-${index}`} className="pl-8 text-xs text-muted-foreground">
                        {held.rejected
                          ? `Billing checks are not finished. They may be waiting on ${held.file_name}, whose last parse was rejected. Re-analyze that report and approve it, and these checks run again.`
                          : `Billing checks are not finished. They may be waiting on ${held.file_name}, which needs review. Approve it and these checks run again.`}
                      </p>
                    ))}
                    <div className="flex flex-wrap items-center gap-2 pl-8">
                      {report.retry_work && (
                        <Button size="sm" onClick={() => void handleReview(report.id, 'approve')} disabled={reviewing === report.id || analyzing === report.id}>
                          {report.retry_work === 'approval' ? 'Resume approval' : 'Retry billing checks'}
                        </Button>
                      )}
                      {(report.parse_status === 'pending' || report.parse_status === 'failed') && (
                        <Button variant="outline" size="sm" onClick={() => handleAnalyzeReport(report.id)} disabled={analyzing === report.id || deleting === report.id}>
                          {analyzing === report.id ? <Loader2 className="w-3 h-3 animate-spin mr-1" /> : <Play className="w-3 h-3 mr-1" />}
                          Analyze
                        </Button>
                      )}
                      {report.parse_status === 'completed' && (
                        <Button variant="outline" size="sm" onClick={() => handleAnalyzeReport(report.id)} disabled={analyzing === report.id || deleting === report.id}>
                          {analyzing === report.id ? <Loader2 className="w-3 h-3 animate-spin mr-1" /> : <RefreshCw className="w-3 h-3 mr-1" />}
                          Re-analyze
                        </Button>
                      )}
                      {report.parser_review_status === 'needs_review' && (
                        <>
                          <Button size="sm" onClick={() => setApproving(report)} disabled={reviewing === report.id}>
                            {reviewing === report.id && <Loader2 className="w-3 h-3 animate-spin mr-1" />}
                            Approve parse
                          </Button>
                          <Button variant="outline" size="sm" onClick={() => { setRejectError(null); setPendingRejectReportId(report.id); }} disabled={reviewing === report.id}>
                            Reject parse
                          </Button>
                        </>
                      )}
                      <Button variant="outline" size="sm" onClick={() => setPendingDeleteReportId(report.id)} disabled={deleting === report.id || analyzing === report.id} className="text-destructive hover:text-destructive hover:bg-destructive/10 border-destructive/30">
                        {deleting === report.id ? <Loader2 className="w-3 h-3 animate-spin mr-1" /> : <Trash2 className="w-3 h-3 mr-1" />}
                        Delete
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <AuditReportsPanel clientId={clientId} reloadToken={`${auditReportsVersion}|${creditReports.map((report) => `${report.id}:${report.parse_status}:${report.parser_review_status ?? ''}`).join(',')}`} />

        <BureauGridSection clientId={clientId} creditReports={creditReports} grid={grid} comparison={comparison ?? null} compare={compare ?? false} onAction={grid ? setGridAction : undefined} actions={GRID_ACTIONS} />
      </div>

      <NextRoundTray clientId={clientId} round={nextRound} />

      {approving && (
        <Dialog title="Approve this parse?" description={approvalSummary(approving)} onClose={() => setApproving(null)}>
          <div className="flex gap-2 pt-2">
            <Button variant="outline" className="flex-1" onClick={() => setApproving(null)}>Cancel</Button>
            <Button className="flex-1" onClick={() => { setApproving(null); void handleReview(approving.id, 'approve'); }}>
              Approve parse
            </Button>
          </div>
        </Dialog>
      )}

      {pendingRejectReportId && (
        <Dialog
          title="Reject this parse?"
          description="Any deletion charges that cite this report as proof go to review. Nothing is billed from it until staff verify those charges again."
          onClose={() => setPendingRejectReportId(null)}
        >
          {rejectError && <p role="alert" className="text-sm text-destructive">{rejectError}</p>}
          <div className="flex gap-2 pt-2">
            <Button variant="outline" className="flex-1" onClick={() => setPendingRejectReportId(null)}>Cancel</Button>
            <Button className="flex-1" disabled={reviewing === pendingRejectReportId} onClick={() => void handleReview(pendingRejectReportId, 'reject')}>
              {reviewing === pendingRejectReportId && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
              Reject parse
            </Button>
          </div>
        </Dialog>
      )}

      <ConfirmDialog
        open={pendingDeleteReportId !== null}
        onOpenChange={(open) => { if (!open) setPendingDeleteReportId(null); }}
        title="Delete Credit Report"
        description="Delete this credit report and all associated data?"
        confirmLabel="Delete"
        onConfirm={confirmDeleteReport}
        variant="danger"
      />

      {grid && gridAction?.kind === 'correct' && (
        <CorrectionDialog key={gridAction.account.key} open clientId={clientId} reportId={grid.reportId} account={gridAction.account} onClose={closeGridAction} />
      )}
      {grid && gridAction?.kind === 'add_item' && (
        <ManualItemDialog open clientId={clientId} reportId={grid.reportId} onClose={closeGridAction} />
      )}
      {gridAction?.kind === 'dispute' && (
        // After router.refresh() the panel reads the refreshed row (a partial add keeps it open).
        <DisputeThisPanel key={gridAction.account.key} open clientId={clientId} account={grid?.accounts.find((account) => account.key === gridAction.account.key) ?? gridAction.account} documents={evidenceDocuments} round={nextRound} onClose={closeGridAction} />
      )}
      {gridAction?.kind === 'not_disputing' && (
        <NotDisputingDialog key={gridAction.account.key} open clientId={clientId} account={gridAction.account} onClose={closeGridAction} />
      )}
    </>
  );
}
