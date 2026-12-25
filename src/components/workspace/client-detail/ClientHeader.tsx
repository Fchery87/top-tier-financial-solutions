'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { ArrowLeft, ExternalLink, FileBarChart, FileText, Loader2, Printer, RefreshCw, Save, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { Input } from '@/components/ui/Input';
import { SaveAuditDraftDialog } from './SaveAuditDraftDialog';
import { bureauOptions } from './types';
import { AUDIT_REPORT_SAVED_EVENT, OPEN_REPORT_UPLOAD_EVENT } from './events';

export function formatClientSince(convertedAt: string | null): string {
  if (!convertedAt) return 'Client since unavailable';
  return `Client since ${new Date(convertedAt).toLocaleDateString()}`;
}

const ALLOWED_TYPES = ['application/pdf', 'text/html', 'text/plain'];

/** Name plus the case-wide actions: refresh, audit report and credit report upload. Contact data lives in the sidebar. */
export interface HeaderScores { transunion: number | null; experian: number | null; equifax: number | null }

/** Long enough for a large PDF; the pop-up cannot be closed while an upload is pending. */
const UPLOAD_TIMEOUT_MS = 180_000;

export function ClientHeader({ clientId, name, hasAnalysis, scores }: {
  clientId: string;
  name: string;
  /** False disables the audit report: there is nothing to report on yet. */
  hasAnalysis: boolean;
  scores: HeaderScores;
}) {
  const router = useRouter();
  const [showUpload, setShowUpload] = React.useState(false);
  const [showReport, setShowReport] = React.useState(false);
  const [showSaveDraft, setShowSaveDraft] = React.useState(false);
  const [uploading, setUploading] = React.useState(false);
  const [bureau, setBureau] = React.useState('combined');
  const [file, setFile] = React.useState<File | null>(null);
  const [reportDate, setReportDate] = React.useState('');
  const [annualDisclosure, setAnnualDisclosure] = React.useState(false);
  const fileInput = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    const open = () => setShowUpload(true);
    window.addEventListener(OPEN_REPORT_UPLOAD_EVENT, open);
    return () => window.removeEventListener(OPEN_REPORT_UPLOAD_EVENT, open);
  }, []);

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files?.[0];
    if (!picked) return;
    if (!ALLOWED_TYPES.includes(picked.type)) {
      toast.error('Please upload a PDF, HTML, or text file');
      return;
    }
    setFile(picked);
  };

  const handleUpload = async () => {
    if (!file) return;
    setUploading(true);
    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('client_id', clientId);
      formData.append('bureau', bureau);
      if (reportDate) formData.append('report_date', reportDate);
      if (annualDisclosure) formData.append('is_annual_disclosure', 'true');
      const response = await fetch('/api/workspace/credit-reports/upload', { method: 'POST', body: formData, signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) });
      if (response.ok) {
        setShowUpload(false);
        setFile(null);
        setBureau('combined');
        setReportDate('');
        setAnnualDisclosure(false);
        router.refresh();
      } else {
        const body = await response.json().catch(() => ({}));
        toast.error(body.error || 'Upload failed');
      }
    } catch (error) {
      // The server may still finish a report the browser stopped waiting for.
      const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
      toast.error(timedOut ? 'The upload took too long. Check the Reports tab before trying again.' : 'Upload failed');
    } finally {
      setUploading(false);
    }
  };

  const openReport = () => {
    window.open(`/workspace/clients/${clientId}/audit-report`, '_blank');
    setShowReport(false);
  };

  return (
    <div className="border-b border-border/50 pb-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <Button variant="ghost" size="icon" aria-label="Back to clients" onClick={() => router.push('/workspace/clients')}>
            <ArrowLeft className="h-5 w-5" />
          </Button>
          <div>
            <p className="font-mono text-[10px] font-medium uppercase tracking-[0.28em] text-secondary">Client Case File</p>
            <h1 className="mt-1 font-display text-2xl font-semibold tracking-tight text-foreground">{name}</h1>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => router.refresh()}>
            <RefreshCw className="mr-2 h-4 w-4" />
            Refresh
          </Button>
          <Button variant="secondary" size="sm" onClick={() => setShowReport(true)} disabled={!hasAnalysis}>
            <FileBarChart className="mr-2 h-4 w-4" />
            Audit Report
          </Button>
          <Button size="sm" onClick={() => setShowUpload(true)}>
            <Upload className="mr-2 h-4 w-4" />
            Upload Report
          </Button>
        </div>
      </div>

      <Dialog
        open={showUpload}
        onClose={() => { if (!uploading) setShowUpload(false); }}
        title="Upload Credit Report"
        description="Upload a PDF or HTML credit report file."
        footer={
          <>
            <Button variant="outline" disabled={uploading} onClick={() => setShowUpload(false)}>Cancel</Button>
            <Button onClick={handleUpload} disabled={!file || uploading}>
              {uploading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}
              Upload
            </Button>
          </>
        }
      >
        <div>
          <label htmlFor="upload-bureau" className="text-sm font-medium">Bureau</label>
          <select id="upload-bureau" value={bureau} onChange={(e) => setBureau(e.target.value)} className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm">
            {bureauOptions.map((b) => <option key={b} value={b}>{b.charAt(0).toUpperCase() + b.slice(1)}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="upload-report-date" className="text-sm font-medium">Report Date (Optional)</label>
          <Input id="upload-report-date" type="date" value={reportDate} onChange={(e) => setReportDate(e.target.value)} aria-describedby={reportDate ? undefined : 'upload-report-date-help'} />
          {!reportDate && (
            <p id="upload-report-date-help" className="mt-1 text-xs text-warning">
              Without a date, this report may not be checked for deletions. We use the date in the file if it has one.
            </p>
          )}
        </div>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-0.5 h-4 w-4 accent-secondary" checked={annualDisclosure} onChange={(e) => setAnnualDisclosure(e.target.checked)} />
          <span>
            <span className="font-medium">Free annual disclosure</span>
            <span className="block text-xs text-muted-foreground">A report from AnnualCreditReport.com.</span>
          </span>
        </label>
        <div>
          <label htmlFor="upload-file" className="text-sm font-medium">File</label>
          <button
            type="button"
            className="mt-1 w-full rounded-lg border-2 border-dashed border-border p-6 text-center transition-colors hover:border-secondary/50"
            onClick={() => fileInput.current?.click()}
          >
            {file ? (
              <span className="block">
                <FileText className="mx-auto mb-2 h-8 w-8 text-secondary" />
                <span className="block text-sm font-medium">{file.name}</span>
                <span className="block text-xs text-muted-foreground">{(file.size / 1024 / 1024).toFixed(2)} MB</span>
              </span>
            ) : (
              <span className="block">
                <Upload className="mx-auto mb-2 h-8 w-8 text-muted-foreground" />
                <span className="block text-sm text-muted-foreground">Click to select a file</span>
                <span className="mt-1 block text-xs text-muted-foreground">PDF, HTML, or TXT (max 10MB)</span>
              </span>
            )}
          </button>
          <input id="upload-file" ref={fileInput} type="file" accept=".pdf,.html,.htm,.txt" onChange={handleFileSelect} className="hidden" />
        </div>
      </Dialog>

      <Dialog
        open={showReport}
        onClose={() => setShowReport(false)}
        title="Generate Audit Report"
        description={`Create a professional credit audit report for ${name || 'this client'}.`}
      >
        <div className="flex justify-between rounded-md border border-border/70 bg-muted/40 p-4 text-sm">
          <span className="text-muted-foreground">Credit Scores:</span>
          <span className="font-medium">{scores.transunion ?? '---'} / {scores.experian ?? '---'} / {scores.equifax ?? '---'}</span>
        </div>
        <div className="space-y-2">
          <Button className="w-full" onClick={openReport}>
            <ExternalLink className="mr-2 h-4 w-4" />
            View Report in New Tab
          </Button>
          <Button variant="outline" className="w-full" onClick={openReport}>
            <Printer className="mr-2 h-4 w-4" />
            Open for Printing / PDF
          </Button>
          <Button variant="outline" className="w-full" onClick={() => { setShowReport(false); setShowSaveDraft(true); }}>
            <Save className="mr-2 h-4 w-4" />
            Save Report as Draft
          </Button>
        </div>
        <div className="pt-2">
          <Button variant="ghost" className="w-full" onClick={() => setShowReport(false)}>Cancel</Button>
        </div>
      </Dialog>

      {showSaveDraft && (
        <SaveAuditDraftDialog clientId={clientId} onClose={() => setShowSaveDraft(false)} onSaved={() => { window.dispatchEvent(new Event(AUDIT_REPORT_SAVED_EVENT)); router.refresh(); }} />
      )}
    </div>
  );
}
