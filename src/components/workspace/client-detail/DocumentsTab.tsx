'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { Download, ExternalLink, FileText, Loader2 } from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card';
import { Dialog } from '@/components/ui/Dialog';
import { Select } from '@/components/ui/Select';
import { Textarea } from '@/components/ui/Textarea';
import { formatDate } from './types';

export type DocumentType =
  | 'government_id' | 'ssn_card' | 'proof_of_address' | 'credit_report'
  | 'agreement_copy' | 'bureau_letter' | 'correspondence' | 'other';

export interface DocumentRow {
  id: string;
  documentType: DocumentType;
  fileName: string;
  uploadedByKind: 'client' | 'staff';
  reviewStatus: 'pending_review' | 'accepted' | 'rejected';
  rejectionReason: string | null;
  createdAt: string | null;
}

export interface OpenRequestRow {
  id: string;
  documentType: DocumentType | null;
  requestedAt: string;
  remindersSent: number;
}

interface DocumentsTabProps {
  clientId: string;
  /** Computed on the server from clients:write. The APIs enforce it regardless. */
  canWrite: boolean;
  documents: DocumentRow[];
  requests: OpenRequestRow[];
}

const TYPE_LABELS: Record<DocumentType, string> = {
  government_id: 'Government ID',
  ssn_card: 'Social Security card',
  proof_of_address: 'Proof of address',
  credit_report: 'Credit report',
  agreement_copy: 'Agreement copy',
  bureau_letter: 'Bureau letter',
  correspondence: 'Correspondence',
  other: 'Other',
};
const TYPE_OPTIONS = (Object.keys(TYPE_LABELS) as DocumentType[]).map((value) => ({ value, label: TYPE_LABELS[value] }));

const STATUS_BADGE = {
  pending_review: { label: 'Needs review', variant: 'warning' },
  accepted: { label: 'Accepted', variant: 'success' },
  rejected: { label: 'Rejected', variant: 'danger' },
} as const;

// The staff upload route accepts PDF, JPEG and PNG (plus GIF and WebP) up to 5 MB.
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const UPLOAD_TYPES = ['application/pdf', 'image/jpeg', 'image/png'];

const time = (value: string | null) => (value ? new Date(value).getTime() : 0);
const newestFirst = (a: DocumentRow, b: DocumentRow) => time(b.createdAt) - time(a.createdAt);

async function errorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === 'string' && body.error) return body.error;
  } catch {
    // Not JSON; use the fallback.
  }
  return fallback;
}

function TypeSelect({ id, value, onChange }: { id: string; value: string; onChange: (value: string) => void }) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-sm font-medium">Document type</label>
      <Select id={id} value={value} onChange={(event) => onChange(event.target.value)} options={TYPE_OPTIONS} />
    </div>
  );
}

function ErrorText({ message }: { message: string | null }) {
  if (!message) return null;
  return <p role="alert" className="text-sm text-destructive">{message}</p>;
}

export function DocumentsTab({ clientId, canWrite, documents, requests }: DocumentsTabProps) {
  const router = useRouter();
  const base = `/api/workspace/clients/${clientId}`;
  const [pendingKey, setPendingKey] = React.useState<string | null>(null);
  const [rowError, setRowError] = React.useState<string | null>(null);
  const [dialog, setDialog] = React.useState<'reject' | 'request' | 'upload' | null>(null);
  const [dialogError, setDialogError] = React.useState<string | null>(null);
  const [rejectTarget, setRejectTarget] = React.useState<DocumentRow | null>(null);
  const [reason, setReason] = React.useState('');
  const [requestType, setRequestType] = React.useState<string>('government_id');
  const [uploadType, setUploadType] = React.useState<string>('government_id');
  const [file, setFile] = React.useState<File | null>(null);

  const needsReview = documents.filter((d) => d.reviewStatus === 'pending_review').sort(newestFirst);
  const others = documents.filter((d) => d.reviewStatus !== 'pending_review').sort(newestFirst);

  function closeDialog() {
    setDialog(null);
    setDialogError(null);
    setRejectTarget(null);
    setReason('');
    setFile(null);
  }

  async function review(document: DocumentRow, body: { decision: 'accept' } | { decision: 'reject'; reason: string }): Promise<boolean> {
    setPendingKey(`review:${document.id}`);
    try {
      const response = await fetch(`${base}/documents/${document.id}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (response.ok) {
        router.refresh();
        return true;
      }
      const message = await errorMessage(response, 'Could not review this document.');
      if (response.status === 409) {
        // Someone else reviewed it first; show the current state.
        router.refresh();
        return false;
      }
      setRowError(message);
      return false;
    } catch {
      setRowError('Could not review this document. Check your connection and try again.');
      return false;
    } finally {
      setPendingKey(null);
    }
  }

  async function accept(document: DocumentRow) {
    setRowError(null);
    const ok = await review(document, { decision: 'accept' });
    if (!ok) setRowError((current) => current ?? 'This document was already reviewed by someone else. The list has been refreshed.');
  }

  async function confirmReject() {
    if (!rejectTarget || !reason.trim()) return;
    setDialogError(null);
    setPendingKey(`review:${rejectTarget.id}`);
    try {
      const response = await fetch(`${base}/documents/${rejectTarget.id}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'reject', reason: reason.trim() }),
      });
      if (response.ok) {
        closeDialog();
        router.refresh();
        return;
      }
      if (response.status === 409) router.refresh();
      setDialogError(await errorMessage(response, 'Could not reject this document.'));
    } catch {
      setDialogError('Could not reject this document. Check your connection and try again.');
    } finally {
      setPendingKey(null);
    }
  }

  async function sendRequest() {
    setDialogError(null);
    setPendingKey('request');
    try {
      const response = await fetch(`${base}/requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'upload_document', documentType: requestType }),
      });
      if (response.ok) {
        closeDialog();
        router.refresh();
        return;
      }
      setDialogError(await errorMessage(response, 'Could not send the request.'));
    } catch {
      setDialogError('Could not send the request. Check your connection and try again.');
    } finally {
      setPendingKey(null);
    }
  }

  async function cancelRequest(request: OpenRequestRow) {
    setRowError(null);
    setPendingKey(`cancel:${request.id}`);
    try {
      const response = await fetch(`${base}/requests/${request.id}`, { method: 'DELETE' });
      if (response.ok || response.status === 409) {
        router.refresh();
        if (!response.ok) setRowError(await errorMessage(response, 'This request is already closed.'));
        return;
      }
      setRowError(await errorMessage(response, 'Could not cancel the request.'));
    } catch {
      setRowError('Could not cancel the request. Check your connection and try again.');
    } finally {
      setPendingKey(null);
    }
  }

  function chooseFile(next: File | null) {
    setDialogError(null);
    if (next && !UPLOAD_TYPES.includes(next.type)) {
      setFile(null);
      setDialogError('Choose a PDF, JPEG or PNG file.');
      return;
    }
    if (next && next.size > MAX_UPLOAD_BYTES) {
      setFile(null);
      setDialogError('That file is larger than 5 MB.');
      return;
    }
    setFile(next);
  }

  async function upload() {
    if (!file) return;
    setDialogError(null);
    setPendingKey('upload');
    try {
      const form = new FormData();
      form.set('document_type', uploadType);
      form.set('file', file);
      const response = await fetch(`${base}/documents`, { method: 'POST', body: form });
      if (response.ok) {
        closeDialog();
        router.refresh();
        return;
      }
      setDialogError(await errorMessage(response, 'Could not upload the document.'));
    } catch {
      setDialogError('Could not upload the document. Check your connection and try again.');
    } finally {
      setPendingKey(null);
    }
  }

  function renderRow(document: DocumentRow) {
    const status = STATUS_BADGE[document.reviewStatus];
    const busy = pendingKey === `review:${document.id}`;
    const href = `${base}/documents/${document.id}/download`;
    return (
      <li key={document.id} data-testid="document-row" className="space-y-2 py-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-sm font-medium">{TYPE_LABELS[document.documentType]}</p>
            <p data-testid="file-name" className="break-words text-sm text-muted-foreground">{document.fileName}</p>
            <p className="text-xs text-muted-foreground">
              {document.uploadedByKind === 'client' ? 'Client' : 'Staff'} · {formatDate(document.createdAt)}
            </p>
          </div>
          <Badge variant={status.variant}>{status.label}</Badge>
        </div>
        {document.reviewStatus === 'rejected' && document.rejectionReason && (
          <p className="break-words text-sm text-muted-foreground">Reason: {document.rejectionReason}</p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline" size="sm">
            <a href={href} target="_blank" rel="noopener noreferrer" aria-label={`View ${document.fileName}`}>
              <ExternalLink className="mr-1 h-4 w-4" aria-hidden="true" />View
            </a>
          </Button>
          <Button asChild variant="outline" size="sm">
            <a href={href} download aria-label={`Download ${document.fileName}`}>
              <Download className="mr-1 h-4 w-4" aria-hidden="true" />Download
            </a>
          </Button>
          {canWrite && document.reviewStatus === 'pending_review' && (
            <>
              <Button size="sm" disabled={busy} onClick={() => void accept(document)} aria-label={`Accept ${document.fileName}`}>
                {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden="true" />}Accept
              </Button>
              <Button
                size="sm"
                variant="destructive"
                disabled={busy}
                aria-label={`Reject ${document.fileName}`}
                onClick={() => { setRowError(null); setRejectTarget(document); setDialog('reject'); }}
              >
                Reject
              </Button>
            </>
          )}
        </div>
      </li>
    );
  }

  return (
    <div className="space-y-4">
      <Card className="border border-border bg-card">
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-2 text-sm font-semibold">
                <FileText className="h-4 w-4" aria-hidden="true" />Documents
              </CardTitle>
              <CardDescription>Identity documents and files for this client</CardDescription>
            </div>
            {canWrite && (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => setDialog('request')}>Request a document</Button>
                <Button size="sm" onClick={() => setDialog('upload')}>Upload</Button>
              </div>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <ErrorText message={rowError} />

          {requests.length > 0 && (
            <section aria-labelledby="open-requests">
              <h3 id="open-requests" className="text-sm font-semibold">Open requests</h3>
              <ul className="divide-y divide-border">
                {requests.map((request) => (
                  <li key={request.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                    <div className="min-w-0">
                      <p className="text-sm font-medium">{request.documentType ? TYPE_LABELS[request.documentType] : 'Document'}</p>
                      <p className="text-xs text-muted-foreground">
                        Requested {formatDate(request.requestedAt)} · {request.remindersSent} {request.remindersSent === 1 ? 'reminder' : 'reminders'} sent
                      </p>
                    </div>
                    {canWrite && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={pendingKey === `cancel:${request.id}`}
                        onClick={() => void cancelRequest(request)}
                        aria-label={`Cancel request for ${request.documentType ? TYPE_LABELS[request.documentType] : 'document'}`}
                      >
                        Cancel request
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {documents.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">No documents yet.</p>
          ) : (
            <>
              {needsReview.length > 0 && (
                <section aria-labelledby="needs-review">
                  <h3 id="needs-review" className="text-sm font-semibold">Needs review</h3>
                  <ul className="divide-y divide-border">{needsReview.map(renderRow)}</ul>
                </section>
              )}
              {others.length > 0 && (
                <section aria-labelledby="all-documents">
                  <h3 id="all-documents" className="text-sm font-semibold">{needsReview.length > 0 ? 'All other documents' : 'All documents'}</h3>
                  <ul className="divide-y divide-border">{others.map(renderRow)}</ul>
                </section>
              )}
            </>
          )}
        </CardContent>
      </Card>

      <Dialog
        open={dialog === 'reject'}
        onClose={closeDialog}
        title="Reject document"
        description="The client sees this reason and can upload a replacement."
        footer={
          <>
            <Button variant="outline" onClick={closeDialog}>Cancel</Button>
            <Button variant="destructive" disabled={!reason.trim() || pendingKey !== null} onClick={() => void confirmReject()}>
              Reject document
            </Button>
          </>
        }
      >
        <div className="space-y-1">
          <label htmlFor="reject-reason" className="text-sm font-medium">Reason</label>
          <Textarea id="reject-reason" value={reason} maxLength={2000} onChange={(event) => setReason(event.target.value)} />
        </div>
        <ErrorText message={dialogError} />
      </Dialog>

      <Dialog
        open={dialog === 'request'}
        onClose={closeDialog}
        title="Request a document"
        description="The client is asked to upload it and reminded until they do."
        footer={
          <>
            <Button variant="outline" onClick={closeDialog}>Cancel</Button>
            <Button disabled={pendingKey === 'request'} onClick={() => void sendRequest()}>Send request</Button>
          </>
        }
      >
        <TypeSelect id="request-type" value={requestType} onChange={setRequestType} />
        <ErrorText message={dialogError} />
      </Dialog>

      <Dialog
        open={dialog === 'upload'}
        onClose={closeDialog}
        title="Upload a document"
        description="PDF, JPEG or PNG, up to 5 MB. Staff uploads are accepted at once."
        footer={
          <>
            <Button variant="outline" onClick={closeDialog}>Cancel</Button>
            <Button disabled={!file || pendingKey === 'upload'} onClick={() => void upload()}>Upload document</Button>
          </>
        }
      >
        <TypeSelect id="upload-type" value={uploadType} onChange={setUploadType} />
        <div className="space-y-1">
          <label htmlFor="upload-document-file" className="text-sm font-medium">File</label>
          <input
            id="upload-document-file"
            type="file"
            accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
            onChange={(event) => chooseFile(event.target.files?.[0] ?? null)}
            className="block w-full text-sm"
          />
        </div>
        <ErrorText message={dialogError} />
      </Dialog>
    </div>
  );
}
