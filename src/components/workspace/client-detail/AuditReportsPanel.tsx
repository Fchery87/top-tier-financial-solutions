'use client';

import * as React from 'react';
import { Loader2, Send } from 'lucide-react';
import { toast } from 'sonner';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Dialog } from './billing/Dialog';
import { describeError, loadAuditReports, releaseAuditReport, type SavedAuditReport } from './billing/api';
import { SaveAuditDraftDialog } from './SaveAuditDraftDialog';

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : 'unknown date');

/** Saved audit reports for a client: drafts are labeled as hidden from the client and can be released. */
export function AuditReportsPanel({ clientId, reloadToken = 0 }: { clientId: string; reloadToken?: number | string }) {
  const [reports, setReports] = React.useState<SavedAuditReport[] | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [releasing, setReleasing] = React.useState<SavedAuditReport | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  const load = React.useCallback(async () => {
    const result = await loadAuditReports(clientId);
    if (result.ok) {
      setReports(result.data.reports);
      setLoadError(null);
    } else {
      setLoadError(describeError(result.body));
    }
  }, [clientId]);

  React.useEffect(() => {
    void load();
  }, [load, reloadToken]);

  const release = async () => {
    if (!releasing) return;
    setBusy(true);
    setError(null);
    try {
      const result = await releaseAuditReport(releasing.id);
      if (!result.ok) {
        setError(describeError(result.body));
        await load();
        return;
      }
      toast.success(result.data.services_rendered_event_id
        ? 'Released to client. The audit fee can now be invoiced.'
        : 'Released to client. The audit fee was not started because this report is not linked to a Credit Audit engagement.');
      setReleasing(null);
      await load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="bg-card border border-border">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div>
          <CardTitle className="text-sm font-semibold">Audit Reports</CardTitle>
          <CardDescription>Saved reports stay hidden from the client until released.</CardDescription>
        </div>
        <Button variant="outline" size="sm" onClick={() => setSaving(true)}>Save new draft</Button>
      </CardHeader>
      <CardContent className="space-y-3">
        {reports === null && !loadError && <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-label="Loading audit reports" />}
        {loadError && <p role="alert" className="text-sm text-destructive">{loadError}</p>}
        {reports?.length === 0 && <p className="text-sm text-muted-foreground">No saved audit reports yet.</p>}
        {reports?.map((report) => (
          <div key={report.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/50 p-3">
            <div className="space-y-1">
              <p className="text-sm font-medium">Generated {day(report.generated_at)}</p>
              {report.release_status === 'released' ? (
                <Badge variant="success">{`Released to client ${day(report.released_at)}`}</Badge>
              ) : (
                <Badge variant="warning">Draft — not visible to the client</Badge>
              )}
            </div>
            {report.release_status === 'draft' && (
              <Button size="sm" onClick={() => { setError(null); setReleasing(report); }}>
                <Send className="w-3 h-3 mr-1" />
                Release to client
              </Button>
            )}
          </div>
        ))}
      </CardContent>

      {releasing && (
        <Dialog
          title="Release this report to the client?"
          description="The client will be able to see it in their portal."
          onClose={() => setReleasing(null)}
        >
          {releasing.service_engagement_id ? (
            <p className="text-sm text-muted-foreground">Releasing starts the audit fee for the linked Credit Audit engagement.</p>
          ) : (
            <p className="text-sm text-warning">Releasing will not start the audit fee because this report is not linked to a Credit Audit engagement.</p>
          )}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex gap-2 pt-2">
            <Button variant="outline" className="flex-1" onClick={() => setReleasing(null)}>Cancel</Button>
            <Button className="flex-1" onClick={() => void release()} disabled={busy}>
              {busy && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
              Release
            </Button>
          </div>
        </Dialog>
      )}

      {saving && <SaveAuditDraftDialog clientId={clientId} onClose={() => setSaving(false)} onSaved={() => void load()} />}
    </Card>
  );
}
