'use client';

import * as React from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/Button';
import { bureauName } from '@/lib/item-timeline';
import { Dialog } from './Dialog';
import { describeError, loadLetterTargets, uploadLetter, type LetterTarget } from './api';

const ACCEPT = 'application/pdf,image/png,image/jpeg';

type Targets = { items: LetterTarget[]; missingSendDate: number; underReview: number; unreadable: number };

const keyOf = (item: LetterTarget) => `${item.disputeId}|${item.negativeItemId}|${item.bureau}`;

const SKIP_TEXT: Record<string, string> = {
  duplicate_tradeline: 'covered by another selected item',
  already_charged: 'already has a charge',
};

export function BureauLetterUploadDialog({ clientId, engagementId, onClose, onChanged }: {
  clientId: string;
  engagementId: string;
  onClose: () => void;
  onChanged: () => void | Promise<void>;
}) {
  const [targets, setTargets] = React.useState<Targets | null>(null);
  const [loadError, setLoadError] = React.useState(false);
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [file, setFile] = React.useState<File | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let active = true;
    void loadLetterTargets(clientId, engagementId).then((result) => {
      if (!active) return;
      if (!result.ok) return setLoadError(true);
      setTargets(result.data);
    });
    return () => { active = false; };
  }, [clientId, engagementId]);

  const open = targets?.items ?? [];
  const rounds = [...new Set(open.map((item) => item.round))].sort((a, b) => a - b);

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
      const result = await uploadLetter(clientId, engagementId, file, open.filter((item) => selected.has(keyOf(item))));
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
        {targets === null && !loadError && <p className="text-sm text-muted-foreground">Loading disputes…</p>}
        {loadError && <p role="alert" className="text-sm text-destructive">Could not load this client&apos;s disputes.</p>}
        {targets !== null && open.length === 0 && <p className="text-sm text-muted-foreground">No sent dispute is waiting for a charge.</p>}
        {targets !== null && targets.missingSendDate > 0 && (
          <p className="text-sm text-muted-foreground">{targets.missingSendDate} {targets.missingSendDate === 1 ? 'account is' : 'accounts are'} not listed because the dispute has no recorded send date.</p>
        )}
        {targets !== null && targets.underReview > 0 && (
          <p className="text-sm text-muted-foreground">{targets.underReview} {targets.underReview === 1 ? 'account is' : 'accounts are'} not listed because the original report is awaiting review.</p>
        )}
        {targets !== null && targets.unreadable > 0 && (
          <p className="text-sm text-muted-foreground">{targets.unreadable} {targets.unreadable === 1 ? 'account is' : 'accounts are'} not listed because the saved account details could not be read.</p>
        )}
        {rounds.map((round) => (
          <div key={round} className="space-y-1">
            <p className="text-xs font-semibold uppercase text-muted-foreground">Round {round}</p>
            {open.filter((item) => item.round === round).map((item) => (
              <label key={keyOf(item)} className="flex items-start gap-2 text-sm">
                <input type="checkbox" className="mt-1" checked={selected.has(keyOf(item))} onChange={() => toggle(keyOf(item))} />
                <span>{item.creditorName}{item.accountNumberMasked ? ` ${item.accountNumberMasked}` : ''}, {bureauName(item.bureau)}</span>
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
