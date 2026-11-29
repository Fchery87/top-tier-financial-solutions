'use client';

import * as React from 'react';
import { CheckCircle2, CircleDashed, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Textarea } from '@/components/ui/Textarea';
import { Dialog as Modal, Field } from './billing/Dialog';

export interface GateCheck {
  key: string;
  label: string;
  source: 'derived' | 'attested';
  passed: boolean;
  checked_at: string | null;
  notes: string | null;
}

/**
 * One Compliance Gate check. State is text plus icon ("Passed" or "Open"), never colour alone. Attested checks get the
 * attest or revoke action when the viewer may write; derived checks say they come from records.
 */
export function GateCheckRow({ check, canAttest, onAttest }: {
  check: GateCheck;
  canAttest: boolean;
  onAttest: (check: GateCheck) => void;
}) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/40 px-3 py-2 text-sm">
      <span className="flex min-w-0 flex-wrap items-center gap-2">
        {check.passed
          ? <CheckCircle2 aria-hidden="true" className="h-4 w-4 shrink-0 text-success" />
          : <CircleDashed aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />}
        <span>{check.label}</span>
        <span className="text-xs font-medium text-muted-foreground">{check.passed ? 'Passed' : 'Open'}</span>
        {!check.passed && check.notes && <span className="text-xs text-muted-foreground">({check.notes})</span>}
      </span>
      {check.source === 'attested' ? (
        canAttest && (
          <Button size="sm" variant="ghost" onClick={() => onAttest(check)}>
            {check.passed ? 'Revoke' : 'Attest'}
          </Button>
        )
      ) : (
        <span className="text-xs text-muted-foreground">From records</span>
      )}
    </li>
  );
}

export function AttestDialog({ check, onClose, onSubmit }: {
  check: GateCheck;
  onClose: () => void;
  onSubmit: (passed: boolean, notes: string) => Promise<void>;
}) {
  const passed = !check.passed;
  const [notes, setNotes] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);

  const submit = async () => {
    setSubmitting(true);
    try {
      await onSubmit(passed, notes.trim());
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      title={passed ? `Attest: ${check.label}` : `Revoke: ${check.label}`}
      description="The note is saved with the check, and the change is logged under your name."
      onClose={onClose}
    >
      <Field label={passed ? 'What did you confirm, and where is the record?' : 'Why is this no longer true?'}>
        <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} />
      </Field>
      <div className="flex gap-2 pt-2">
        <Button variant="outline" className="flex-1" onClick={onClose}>Cancel</Button>
        <Button className="flex-1" onClick={submit} disabled={!notes.trim() || submitting}>
          {submitting && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
          {passed ? 'Attest' : 'Revoke'}
        </Button>
      </div>
    </Modal>
  );
}
