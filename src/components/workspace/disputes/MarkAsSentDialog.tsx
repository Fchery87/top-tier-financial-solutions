'use client';

import * as React from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { Input } from '@/components/ui/Input';
import { defaultSubmissionRecipient, readSubmissionRefusal, SUBMISSION_METHODS } from '@/lib/disputes/submission-form';

export interface MarkAsSentDispute {
  id: string;
  bureau: string;
  creditor_name?: string | null;
  target_recipient?: string | null;
}

interface Props {
  dispute: MarkAsSentDispute | null;
  open: boolean;
  onClose: () => void;
  onSent: () => void;
}

export function MarkAsSentDialog({ dispute, open, onClose, onSent }: Props) {
  if (!open || !dispute) return null;
  // Keyed so each dispute starts from its own defaults.
  return <MarkAsSentForm key={dispute.id} dispute={dispute} onClose={onClose} onSent={onSent} />;
}

const localToday = () => {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
};

function MarkAsSentForm({ dispute, onClose, onSent }: { dispute: MarkAsSentDispute; onClose: () => void; onSent: () => void }) {
  const [method, setMethod] = React.useState('');
  const [recipient, setRecipient] = React.useState(() => defaultSubmissionRecipient({
    targetRecipient: dispute.target_recipient,
    bureau: dispute.bureau,
    creditorName: dispute.creditor_name,
  }));
  const [sentOn, setSentOn] = React.useState(localToday);
  const [tracking, setTracking] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [refusal, setRefusal] = React.useState<{ message: string; blockers: string[] } | null>(null);

  const submit = async () => {
    setSaving(true);
    setRefusal(null);
    try {
      // Today is sent "now"; an earlier day is stored at noon UTC so it reads as that day in every US time zone.
      const sentAt = sentOn && sentOn !== localToday() ? `${sentOn}T12:00:00.000Z` : new Date().toISOString();
      const response = await fetch(`/api/workspace/disputes/${dispute.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: 'sent',
          sentAt,
          submissionDate: sentAt,
          submissionMethod: method,
          submissionRecipient: recipient.trim(),
          trackingNumber: tracking.trim() || null,
        }),
      });
      if (!response.ok) {
        const next = readSubmissionRefusal(await response.json().catch(() => null), 'Failed to mark dispute as sent');
        setRefusal(next);
        toast.error(next.message);
        return;
      }
      toast.success('Dispute marked as sent.');
      onSent();
    } catch {
      toast.error('Failed to mark dispute as sent');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      // No dismissal while saving: a send that finishes after a close would close whatever dialog is open by then.
      onClose={saving ? () => {} : onClose}
      hideCloseButton={saving}
      title="Mark as Sent"
      description="Record the Submission Tracking for this letter."
      footer={(
        <>
          <Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button onClick={submit} disabled={saving || !method || !recipient.trim()}>
            {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Confirm sent
          </Button>
        </>
      )}
    >
      <div className="space-y-3">
        <label className="block text-sm font-medium">
          Submission method
          <select value={method} onChange={(event) => setMethod(event.target.value)} className="mt-1 h-10 w-full rounded-md border border-input bg-background px-3 text-sm">
            <option value="" disabled>Choose a method</option>
            {SUBMISSION_METHODS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
        <label className="block text-sm font-medium">
          Recipient
          <Input className="mt-1" value={recipient} onChange={(event) => setRecipient(event.target.value)} />
        </label>
        <label className="block text-sm font-medium">
          Date sent
          <Input className="mt-1" type="date" max={localToday()} value={sentOn} onChange={(event) => setSentOn(event.target.value)} />
        </label>
        <label className="block text-sm font-medium">
          Tracking number
          <Input className="mt-1" placeholder="Optional" value={tracking} onChange={(event) => setTracking(event.target.value)} />
        </label>
        {refusal && (
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm">
            <p className="font-medium">{refusal.message}</p>
            {refusal.blockers.length > 0 && (
              <ul className="mt-1 list-disc pl-5">
                {refusal.blockers.map((blocker) => <li key={blocker}>{blocker}</li>)}
              </ul>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
