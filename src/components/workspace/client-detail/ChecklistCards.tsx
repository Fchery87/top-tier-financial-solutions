'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { CheckCircle2, CircleDashed, ClipboardCheck, FileText } from 'lucide-react';
import { Badge, type BadgeVariant } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card';
import { Dialog } from '@/components/ui/Dialog';
import type { RequiredDocStatus } from '@/lib/client-workspace/stage-steps';
import { AttestDialog, GateCheckRow, type GateCheck } from './GateCheckRow';

export interface RequiredDocumentRow {
  key: 'government_id' | 'proof_of_address' | 'signed_agreement';
  label: string;
  status: RequiredDocStatus;
}

export interface ChecklistCardsProps {
  clientId: string;
  /** The active engagement the gate belongs to; null when the client has none. */
  engagementId: string | null;
  /** Null when the viewer may not read the gate. */
  gateChecks: GateCheck[] | null;
  /** Computed on the server (agreements:write). The API enforces it regardless. */
  canAttest: boolean;
  /** Computed on the server (clients:write). The API enforces it regardless. */
  canWrite: boolean;
  steps: Array<{ key: string; label: string; done: boolean }>;
  documents: RequiredDocumentRow[];
}

const STATUS_BADGE: Record<RequiredDocStatus, { label: string; variant: BadgeVariant }> = {
  missing: { label: 'Missing', variant: 'danger' },
  requested: { label: 'Requested', variant: 'info' },
  pending_review: { label: 'Needs review', variant: 'warning' },
  rejected: { label: 'Rejected', variant: 'danger' },
  accepted: { label: 'Accepted', variant: 'success' },
};

async function errorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === 'string' && body.error) return body.error;
  } catch {
    // Not JSON; use the fallback.
  }
  return fallback;
}

export function ChecklistCards({ clientId, engagementId, gateChecks, canAttest, canWrite, steps, documents }: ChecklistCardsProps) {
  const router = useRouter();
  const [attesting, setAttesting] = React.useState<GateCheck | null>(null);
  const [requesting, setRequesting] = React.useState<RequiredDocumentRow | null>(null);
  const [requestError, setRequestError] = React.useState<string | null>(null);
  const [sending, setSending] = React.useState(false);

  async function attest(check: GateCheck, passed: boolean, notes: string) {
    try {
      const response = await fetch(`/api/workspace/service-engagements/${engagementId}/compliance-gate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ checkKey: check.key, passed, notes }),
      });
      if (response.ok) {
        toast.success('Check updated');
        setAttesting(null);
        router.refresh();
        return;
      }
      toast.error(await errorMessage(response, 'Could not update this check.'));
    } catch {
      toast.error('Could not update this check. Check your connection and try again.');
    }
  }

  async function sendRequest() {
    if (!requesting || requesting.key === 'signed_agreement') return;
    setRequestError(null);
    setSending(true);
    try {
      const response = await fetch(`/api/workspace/clients/${clientId}/requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'upload_document', documentType: requesting.key }),
      });
      if (response.ok) {
        setRequesting(null);
        router.refresh();
        return;
      }
      setRequestError(await errorMessage(response, 'Could not send the request.'));
    } catch {
      setRequestError('Could not send the request. Check your connection and try again.');
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
      <Card className="bg-card border border-border">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm font-semibold">
            <ClipboardCheck aria-hidden="true" className="h-4 w-4 text-secondary" />
            <h2>Onboarding and progress</h2>
          </CardTitle>
          <CardDescription>Compliance Gate checks, then the steps for the current stage.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {!engagementId ? (
            <p className="text-sm text-muted-foreground">No active engagement yet.</p>
          ) : gateChecks === null ? (
            <p className="text-sm text-muted-foreground">The onboarding checks are not available to your role.</p>
          ) : (
            <ul aria-label="Compliance gate checks" className="space-y-1">
              {gateChecks.map((check) => (
                <GateCheckRow key={check.key} check={check} canAttest={canAttest} onAttest={setAttesting} />
              ))}
            </ul>
          )}
          {steps.length > 0 && (
            <ul aria-label="Stage steps" className="space-y-1">
              {steps.map((step) => (
                <li key={step.key} className="flex flex-wrap items-center gap-2 rounded-md bg-muted/40 px-3 py-2 text-sm">
                  {step.done
                    ? <CheckCircle2 aria-hidden="true" className="h-4 w-4 shrink-0 text-success" />
                    : <CircleDashed aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />}
                  <span>{step.label}</span>
                  <span className="text-xs font-medium text-muted-foreground">{step.done ? 'Done' : 'Open'}</span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card className="bg-card border border-border">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm font-semibold">
            <FileText aria-hidden="true" className="h-4 w-4 text-secondary" />
            <h2>Required documents</h2>
          </CardTitle>
          <CardDescription>Only accepted documents count as satisfied.</CardDescription>
        </CardHeader>
        <CardContent>
          <ul aria-label="Required documents" className="space-y-1">
            {documents.map((document) => {
              const badge = STATUS_BADGE[document.status];
              const canRequest = canWrite && document.key !== 'signed_agreement' && (document.status === 'missing' || document.status === 'rejected');
              return (
                <li key={document.key} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/40 px-3 py-2 text-sm">
                  <span className="flex flex-wrap items-center gap-2">
                    <span>{document.label}</span>
                    <Badge variant={badge.variant}>{badge.label}</Badge>
                  </span>
                  {canRequest && (
                    <Button
                      size="sm"
                      variant="outline"
                      aria-label={`Request ${document.label}`}
                      onClick={() => { setRequestError(null); setRequesting(document); }}
                    >
                      Request
                    </Button>
                  )}
                  {document.status === 'pending_review' && (
                    <Link
                      href={`/workspace/clients/${clientId}/documents`}
                      aria-label={`Review ${document.label}`}
                      className="text-xs font-medium text-secondary underline underline-offset-2"
                    >
                      Review
                    </Link>
                  )}
                </li>
              );
            })}
          </ul>
        </CardContent>
      </Card>

      {attesting && engagementId && (
        <AttestDialog
          check={attesting}
          onClose={() => setAttesting(null)}
          onSubmit={(passed, notes) => attest(attesting, passed, notes)}
        />
      )}

      <Dialog
        open={requesting !== null}
        onClose={() => setRequesting(null)}
        title={requesting ? `Request ${requesting.label}` : 'Request a document'}
        description="The client is asked to upload it and reminded until they do."
        footer={
          <>
            <Button variant="outline" onClick={() => setRequesting(null)}>Cancel</Button>
            <Button disabled={sending} onClick={() => void sendRequest()}>Send request</Button>
          </>
        }
      >
        {requestError && <p role="alert" className="text-sm text-destructive">{requestError}</p>}
      </Dialog>
    </div>
  );
}
