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
import type { CreditReport, CreditAccount } from './types';
import { appearsOnBureau, formatDate } from './types';
import { formatCurrency } from '@/lib/format';
import { Dialog } from './billing/Dialog';
import { describeError, reviewParse } from './billing/api';
import { AuditReportsPanel } from './AuditReportsPanel';
import { AUDIT_REPORT_SAVED_EVENT, OPEN_REPORT_UPLOAD_EVENT } from './events';

interface ReportsTabProps {
  clientId: string;
  creditReports: CreditReport[];
  creditAccounts: CreditAccount[];
}

export function ReportsTab({
  clientId,
  creditReports,
  creditAccounts,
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
  const [reviewing, setReviewing] = React.useState<string | null>(null);
  const [pendingRejectReportId, setPendingRejectReportId] = React.useState<string | null>(null);
  const [rejectError, setRejectError] = React.useState<string | null>(null);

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
                    <div className="flex items-center gap-2 pl-8">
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
                          <Button size="sm" onClick={() => void handleReview(report.id, 'approve')} disabled={reviewing === report.id}>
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

        {creditAccounts.length > 0 && (
          <Card className="bg-card border border-border">
            <CardHeader>
              <CardTitle className="text-sm font-semibold">Credit Accounts</CardTitle>
              <CardDescription>{creditAccounts.length} account(s) on file (all tradelines)</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border">
                      <th className="text-left p-2 font-medium">Creditor</th>
                      <th className="text-left p-2 font-medium">Type</th>
                      <th className="text-left p-2 font-medium">Bureaus</th>
                      <th className="text-right p-2 font-medium">Balance</th>
                      <th className="text-right p-2 font-medium">Limit</th>
                      <th className="text-left p-2 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {creditAccounts.map((account) => (
                      <tr key={account.id} className={`border-b border-border/50 ${account.is_negative ? 'bg-destructive/[0.05]' : ''}`}>
                        <td className="p-2">
                          <p className="font-medium">{account.creditor_name}</p>
                          {account.account_number && <p className="text-xs text-muted-foreground">****{account.account_number.slice(-4)}</p>}
                        </td>
                        <td className="p-2 text-muted-foreground capitalize">{account.account_type?.replace('_', ' ') || '—'}</td>
                        <td className="p-2">
                          <div className="flex items-center gap-1">
                            {['transunion', 'experian', 'equifax'].map((bureau) => {
                              const onBureau = appearsOnBureau(account, bureau);
                              const bureauBalance = bureau === 'transunion' ? account.transunion_balance
                                : bureau === 'experian' ? account.experian_balance
                                : account.equifax_balance;
                              const bureauDate = bureau === 'transunion' ? account.transunion_date
                                : bureau === 'experian' ? account.experian_date
                                : account.equifax_date;
                              return (
                                <span
                                  key={bureau}
                                  className={`text-xs px-1.5 py-0.5 rounded font-medium ${
                                    onBureau
                                      ? 'bg-secondary/15 text-secondary'
                                      : 'bg-muted/30 text-muted-foreground/30'
                                  }`}
                                  title={onBureau
                                    ? `${bureau.charAt(0).toUpperCase() + bureau.slice(1)}${bureauBalance ? ` - $${(bureauBalance / 100).toFixed(2)}` : ''}${bureauDate ? ` (${new Date(bureauDate).toLocaleDateString()})` : ''}`
                                    : `Not reported on ${bureau.charAt(0).toUpperCase() + bureau.slice(1)}`}
                                >
                                  {bureau === 'transunion' ? 'TU' : bureau === 'experian' ? 'EXP' : 'EQ'}
                                </span>
                              );
                            })}
                          </div>
                        </td>
                        <td className="p-2 text-right">{account.balance ? formatCurrency(account.balance) : '—'}</td>
                        <td className="p-2 text-right">{account.credit_limit ? formatCurrency(account.credit_limit) : '—'}</td>
                        <td className="p-2">
                          <div className="flex flex-col gap-1">
                            <span className={`px-2 py-1 rounded-full text-xs ${account.payment_status === 'current' ? 'bg-success/10 text-success' : account.is_negative ? 'bg-destructive/10 text-destructive' : 'bg-muted text-muted-foreground'}`}>
                              {account.payment_status?.replace('_', ' ') || account.account_status || '—'}
                            </span>
                            {account.payment_history_grid && Object.keys(account.payment_history_grid).length > 0 && (
                              <span className="text-[11px] text-muted-foreground">
                                Payment history: {Object.entries(account.payment_history_grid)
                                  .map(([bureau, history]) => `${bureau.toUpperCase()} ${Object.values(history).slice(0, 4).join(' ')}`)
                                  .join(' • ')}
                              </span>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
        )}
      </div>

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
    </>
  );
}
