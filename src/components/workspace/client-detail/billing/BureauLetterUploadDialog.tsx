'use client';

import * as React from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/Button';
import { bureauName } from '@/lib/item-timeline';
import type { SpecificBureau } from '@/lib/tradeline-matching';
import { Dialog } from './Dialog';
import { describeError, loadClientDisputes, uploadLetter, type Charge } from './api';

const BUREAUS = new Set(['transunion', 'experian', 'equifax']);
const ACCEPT = 'application/pdf,image/png,image/jpeg';

type DisputeRow = { id: string; bureau: string; round: number | null; creditor_name: string | null };

const SKIP_TEXT: Record<string, string> = {
  duplicate_tradeline: 'covered by another selected item',
  already_charged: 'already has a charge',
};

export function BureauLetterUploadDialog({ clientId, engagementId, charges, onClose, onChanged }: {
  clientId: string;
  engagementId: string;
  charges: Charge[];
  onClose: () => void;
  onChanged: () => void | Promise<void>;
}) {
  const [disputes, setDisputes] = React.useState<DisputeRow[] | null>(null);
  const [loadError, setLoadError] = React.useState(false);
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [file, setFile] = React.useState<File | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let active = true;
    void loadClientDisputes(clientId).then((result) => {
      if (!active) return;
      if (!result.ok) return setLoadError(true);
      setDisputes(result.data.disputes ?? []);
    });
    return () => { active = false; };
  }, [clientId]);

  // A dispute already has a live charge when a non-rejected charge exists for the same creditor on that bureau.
  const liveKeys = new Set(
    charges.filter((charge) => charge.status !== 'rejected').map((charge) => `${charge.bureau}|${charge.creditorName.trim().toLowerCase()}`),
  );
  const open = (disputes ?? []).filter((dispute) => BUREAUS.has(dispute.bureau)
    && !liveKeys.has(`${dispute.bureau}|${(dispute.creditor_name ?? '').trim().toLowerCase()}`));
  const rounds = [...new Set(open.map((dispute) => dispute.round ?? 1))].sort((a, b) => a - b);

  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  };

  const submit = async () => {
    if (!file || selected.size === 0) return;
    setBusy(true);
    setError(null);
    try {
      const result = await uploadLetter(clientId, engagementId, file, [...selected]);
      if (!result.ok) return setError(describeError(result.body));
      const { created, needsReview, skipped } = result.data;
      toast.success(`${created} ${created === 1 ? 'charge' : 'charges'} created${needsReview > 0 ? `, ${needsReview} need review` : ''}`);
      if (skipped.length > 0) {
        toast.warning(`${skipped.length} ${skipped.length === 1 ? 'item was' : 'items were'} skipped: ${[...new Set(skipped.map((item) => SKIP_TEXT[item.reason] ?? 'not eligible'))].join(', ')}`);
      }
      await onChanged();
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title="Upload bureau letter" description="The letter is saved as proof for every item you tick below." onClose={onClose} size="lg">
      <div className="space-y-1">
        <label htmlFor="letter-file" className="text-sm font-medium">Letter file (PDF, PNG or JPEG)</label>
        <input
          id="letter-file"
          type="file"
          accept={ACCEPT}
          className="block w-full text-sm"
          onChange={(event) => setFile(event.target.files?.[0] ?? null)}
        />
      </div>

      <fieldset className="space-y-3">
        <legend className="text-sm font-medium">Items this letter covers</legend>
        {disputes === null && !loadError && <p className="text-sm text-muted-foreground">Loading disputes…</p>}
        {loadError && <p role="alert" className="text-sm text-destructive">Could not load this client&apos;s disputes.</p>}
        {disputes !== null && open.length === 0 && <p className="text-sm text-muted-foreground">Every dispute already has a charge.</p>}
        {rounds.map((round) => (
          <div key={round} className="space-y-1">
            <p className="text-xs font-semibold uppercase text-muted-foreground">Round {round}</p>
            {open.filter((dispute) => (dispute.round ?? 1) === round).map((dispute) => (
              <label key={dispute.id} className="flex items-start gap-2 text-sm">
                <input type="checkbox" className="mt-1" checked={selected.has(dispute.id)} onChange={() => toggle(dispute.id)} />
                <span>{dispute.creditor_name ?? 'Unnamed account'}, {bureauName(dispute.bureau as SpecificBureau)}</span>
              </label>
            ))}
          </div>
        ))}
      </fieldset>

      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex gap-2 pt-2">
        <Button variant="outline" className="flex-1" onClick={onClose}>Cancel</Button>
        <Button className="flex-1" onClick={submit} disabled={busy || !file || selected.size === 0}>
          {busy && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
          Upload letter
        </Button>
      </div>
    </Dialog>
  );
}
