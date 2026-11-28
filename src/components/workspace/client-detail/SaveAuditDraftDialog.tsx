'use client';

import * as React from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/Button';
import { Select } from '@/components/ui/Select';
import { Dialog, Field } from './billing/Dialog';
import { describeError, loadAuditReports, saveAuditDraft, type CreditAuditEngagementOption } from './billing/api';

const NOT_LINKED = '__none__';
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : 'unknown date');

/**
 * Saves the current audit report as a draft. The draft is linked to the client's Credit Audit
 * engagement (sent automatically when there is exactly one, asked when there are several) so that
 * releasing it can start the audit fee.
 */
export function SaveAuditDraftDialog({ clientId, onClose, onSaved }: {
  clientId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [engagements, setEngagements] = React.useState<CreditAuditEngagementOption[] | null>(null);
  const [choice, setChoice] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let live = true;
    void loadAuditReports(clientId).then((result) => {
      if (!live) return;
      if (result.ok) setEngagements(result.data.credit_audit_engagements);
      else setError(describeError(result.body));
    });
    return () => { live = false; };
  }, [clientId]);

  const needsChoice = (engagements?.length ?? 0) > 1;
  const engagementId = engagements?.length === 1 ? engagements[0].id : needsChoice && choice && choice !== NOT_LINKED ? choice : null;
  const canSave = engagements !== null && !busy && (!needsChoice || choice !== '');

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await saveAuditDraft(clientId, engagementId);
      if (!result.ok) {
        setError(describeError(result.body));
        return;
      }
      toast.success('Draft saved. The client cannot see it until you release it.');
      onSaved();
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title="Save audit report as draft" description="Drafts are not visible to the client until staff release them." onClose={onClose}>
      {engagements === null && !error && <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-label="Loading engagements" />}
      {engagements?.length === 0 && (
        <p className="text-sm text-muted-foreground">This client has no Credit Audit engagement. The draft will be saved without one, and releasing it will not start the audit fee.</p>
      )}
      {engagements?.length === 1 && (
        <p className="text-sm text-muted-foreground">This draft will be linked to the Credit Audit engagement opened {day(engagements[0].opened_at)}.</p>
      )}
      {needsChoice && (
        <Field label="Credit Audit engagement">
          <Select
            value={choice}
            onChange={(event) => setChoice(event.target.value)}
            placeholder="Choose an engagement"
            options={[
              ...engagements!.map((engagement) => ({ value: engagement.id, label: `Opened ${day(engagement.opened_at)}${engagement.status ? ` (${engagement.status})` : ''}` })),
              { value: NOT_LINKED, label: 'Do not link to an engagement' },
            ]}
          />
        </Field>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex gap-2 pt-2">
        <Button variant="outline" className="flex-1" onClick={onClose}>Cancel</Button>
        <Button className="flex-1" onClick={() => void save()} disabled={!canSave}>
          {busy && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
          Save draft
        </Button>
      </div>
    </Dialog>
  );
}
