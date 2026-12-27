'use client';

import * as React from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Download, Loader2, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card';
import { Select } from '@/components/ui/Select';
import { Textarea } from '@/components/ui/Textarea';
import { formatDate } from '@/lib/format';
import type { SecondaryBureau } from '@/lib/secondary-bureaus';

const STATUS_LABELS = {
  not_requested: 'Not requested',
  requested: 'Requested',
  active: 'Active',
  lifted: 'Lifted',
  declined: 'Declined',
} as const;
type FreezeStatus = keyof typeof STATUS_LABELS;

interface Freeze {
  bureau: string;
  freeze_status: FreezeStatus;
  opt_out_requested: boolean;
  requested_at: string | null;
  confirmed_at: string | null;
  notes: string | null;
  /** A note is saved but cannot be read; it stays unless staff replace or clear it. */
  notes_unreadable?: boolean;
  updated_at?: string | null;
}

const emptyFreeze = (bureau: string): Freeze => ({
  bureau, freeze_status: 'not_requested', opt_out_requested: false, requested_at: null, confirmed_at: null, notes: null,
});

/** The one stored date is the freeze's once a freeze was asked for, else the opt-out's. */
function requestedText({ freeze_status, opt_out_requested, requested_at }: Freeze): string {
  if (freeze_status === 'not_requested' && !opt_out_requested) return 'Requested: Not yet';
  const label = freeze_status === 'not_requested' ? 'Opt-out requested' : 'Freeze requested';
  return `${label}: ${requested_at ? formatDate(requested_at) : 'Date not recorded'}`;
}

async function errorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === 'string' && body.error) return body.error;
  } catch {
    // Not JSON; use the fallback.
  }
  return fallback;
}

/** The seven secondary consumer reporting agencies: freeze and opt-out tracking, letters and factual disputes. */
export function SecondaryBureausCard({ clientId, bureaus, canWrite }: {
  clientId: string;
  bureaus: SecondaryBureau[];
  canWrite: boolean;
}) {
  const url = `/api/workspace/clients/${clientId}/secondary-bureau-freezes`;
  const [freezes, setFreezes] = React.useState<Record<string, Freeze> | null>(null);
  const [failed, setFailed] = React.useState(false);

  const load = React.useCallback(async () => {
    setFailed(false);
    try {
      const response = await fetch(url);
      if (!response.ok) return setFailed(true);
      const body = (await response.json()) as { freezes: Freeze[] };
      setFreezes(Object.fromEntries(body.freezes.map((freeze) => [freeze.bureau, freeze])));
    } catch {
      setFailed(true);
    }
  }, [url]);

  React.useEffect(() => { void load(); }, [load]);

  return (
    <Card className="bg-card border border-border mt-6">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm font-semibold">
          <ShieldCheck aria-hidden="true" className="h-4 w-4 text-secondary" />
          <h2>Secondary Bureaus</h2>
        </CardTitle>
        <CardDescription>Security freezes, opt-outs and factual disputes for the seven secondary agencies. Freeze and opt-out letters enclose no ID or proof of address, so add any the agency asks for before mailing.</CardDescription>
      </CardHeader>
      <CardContent>
        {failed ? (
          <div className="flex flex-wrap items-center gap-3">
            <p role="alert" className="text-sm text-destructive">Could not load the agency statuses.</p>
            <Button size="sm" variant="outline" onClick={() => void load()}>Try again</Button>
          </div>
        ) : freezes === null ? (
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
            Loading agency status
          </p>
        ) : (
          <ul className="space-y-3">
            {bureaus.map((bureau) => (
              <BureauRow
                key={bureau.id}
                clientId={clientId}
                url={url}
                bureau={bureau}
                saved={freezes[bureau.id] ?? emptyFreeze(bureau.id)}
                canWrite={canWrite}
                onSaved={(freeze) => setFreezes((current) => ({ ...current, [freeze.bureau]: freeze }))}
              />
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function BureauRow({ clientId, url, bureau, saved, canWrite, onSaved }: {
  clientId: string;
  url: string;
  bureau: SecondaryBureau;
  saved: Freeze;
  canWrite: boolean;
  onSaved: (freeze: Freeze) => void;
}) {
  const id = (field: string) => `secondary-${bureau.id}-${field}`;
  const [status, setStatus] = React.useState<FreezeStatus>(saved.freeze_status);
  const [optOut, setOptOut] = React.useState(saved.opt_out_requested);
  const [notes, setNotes] = React.useState(saved.notes ?? '');
  const [clearUnreadable, setClearUnreadable] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [downloading, setDownloading] = React.useState<string | null>(null);
  const [downloadError, setDownloadError] = React.useState<string | null>(null);
  const [staleError, setStaleError] = React.useState<string | null>(null);

  // Only what staff changed is sent, so saving a note never restamps a status.
  const changes = {
    ...(status !== saved.freeze_status ? { freeze_status: status } : {}),
    ...(optOut !== saved.opt_out_requested ? { opt_out_requested: optOut } : {}),
    ...(notes.trim() !== (saved.notes ?? '') ? { notes: notes.trim() || null } : saved.notes_unreadable && clearUnreadable ? { notes: null } : {}),
  };
  const dirty = Object.keys(changes).length > 0;

  function show(freeze: Freeze) {
    setStatus(freeze.freeze_status);
    setOptOut(freeze.opt_out_requested);
    setNotes(freeze.notes ?? '');
    setClearUnreadable(false);
    onSaved(freeze);
  }

  /** Replaces what is typed with what is stored now, after a save was refused as out of date. */
  async function loadLatest() {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error('load failed');
      const { freezes } = (await response.json()) as { freezes: Freeze[] };
      show(freezes.find((freeze) => freeze.bureau === bureau.id) ?? emptyFreeze(bureau.id));
      setStaleError(null);
    } catch {
      toast.error('Could not load the latest version. Try again.');
    }
  }

  async function save() {
    setSaving(true);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bureau: bureau.id, ...changes, expected_updated_at: saved.updated_at ?? null }),
      });
      if (response.status === 409) {
        setStaleError(await errorMessage(response, 'This agency changed. Your change was not saved.'));
        return;
      }
      if (!response.ok) {
        toast.error(await errorMessage(response, 'Could not save this agency.'));
        return;
      }
      const { freeze } = (await response.json()) as { freeze: Freeze };
      show(freeze);
      setStaleError(null);
      toast.success(`${bureau.name} saved`);
    } catch {
      toast.error('Could not save this agency. Check your connection and try again.');
    } finally {
      setSaving(false);
    }
  }

  async function download(type: 'freeze' | 'opt_out') {
    setDownloading(type);
    setDownloadError(null);
    try {
      const response = await fetch(`${url}/letter?bureau=${bureau.id}&type=${type}`);
      if (!response.ok) {
        setDownloadError(await errorMessage(response, 'Could not prepare the letter.'));
        return;
      }
      const href = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = href;
      link.download = `${bureau.id}-${type.replace('_', '-')}-letter.pdf`;
      link.click();
      URL.revokeObjectURL(href);
    } catch {
      setDownloadError('Could not prepare the letter. Check your connection and try again.');
    } finally {
      setDownloading(null);
    }
  }

  return (
    <li aria-labelledby={id('name')} className="space-y-3 rounded-md bg-muted/40 p-3 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 id={id('name')} className="font-medium">{bureau.name}</h3>
          <p className="whitespace-pre-line text-xs text-muted-foreground">{bureau.address.trim()}</p>
        </div>
        <div className="text-xs text-muted-foreground">
          <p>{requestedText(saved)}</p>
          <p>Freeze confirmed: {saved.confirmed_at ? formatDate(saved.confirmed_at) : 'Not yet'}</p>
        </div>
      </div>

      {canWrite ? (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor={id('status')} className="text-xs font-medium">Freeze status</label>
              <Select
                id={id('status')}
                value={status}
                disabled={saving}
                onChange={(event) => setStatus(event.target.value as FreezeStatus)}
                options={Object.entries(STATUS_LABELS).map(([value, label]) => ({ value, label }))}
              />
              <label className="flex items-center gap-2 pt-1">
                <input type="checkbox" className="h-4 w-4" checked={optOut} disabled={saving} onChange={(event) => setOptOut(event.target.checked)} />
                Opt-out requested
              </label>
            </div>
            <div className="space-y-1">
              <label htmlFor={id('notes')} className="text-xs font-medium">Notes</label>
              <Textarea id={id('notes')} rows={2} maxLength={2000} value={notes} disabled={saving}
                aria-describedby={saved.notes_unreadable ? id('notes-hint') : undefined}
                onChange={(event) => { setNotes(event.target.value); if (event.target.value.trim()) setClearUnreadable(false); }} />
              {saved.notes_unreadable && (
                <>
                  <p id={id('notes-hint')} className="text-xs text-muted-foreground">
                    The saved note could not be read. Leave this blank to keep it, or type a new note to replace it.
                  </p>
                  <label className="flex items-center gap-2 text-xs">
                    <input type="checkbox" className="h-4 w-4" checked={clearUnreadable} disabled={saving}
                      onChange={(event) => { setClearUnreadable(event.target.checked); if (event.target.checked) setNotes(''); }} />
                    Clear saved note
                  </label>
                </>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" aria-label={`Save ${bureau.name}`} disabled={!dirty || saving} onClick={() => void save()}>
              {saving && <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" />}
              Save
            </Button>
            {([['freeze', 'freeze letter'], ...(bureau.optOutLetter ? [['opt_out', 'opt-out letter'] as const] : [])] as const).map(([type, label]) => (
              <Button
                key={type}
                size="sm"
                variant="outline"
                aria-label={`Download ${label} for ${bureau.name}`}
                disabled={downloading !== null}
                onClick={() => void download(type)}
              >
                {downloading === type
                  ? <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" />
                  : <Download aria-hidden="true" className="mr-2 h-4 w-4" />}
                {label.charAt(0).toUpperCase() + label.slice(1)}
              </Button>
            ))}
            <Link
              href={`/workspace/disputes/wizard?${new URLSearchParams({ client: clientId, bureau: bureau.id }).toString()}`}
              aria-label={`Start factual dispute with ${bureau.name}`}
              className="rounded-sm text-xs font-medium text-secondary underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Start factual dispute
            </Link>
          </div>
          {!bureau.optOutLetter && <p className="text-xs text-muted-foreground">Opt-out wording not confirmed for this agency</p>}
          {staleError && (
            <div className="flex flex-wrap items-center gap-2">
              <p role="alert" className="text-sm text-destructive">{staleError}</p>
              <Button size="sm" variant="outline" onClick={() => void loadLatest()}>Load the latest</Button>
            </div>
          )}
          {downloadError && <p role="alert" className="text-sm text-destructive">{downloadError}</p>}
        </>
      ) : (
        <div className="space-y-1 text-xs">
          <p>Freeze status: {STATUS_LABELS[saved.freeze_status]}</p>
          <p>Opt-out: {saved.opt_out_requested ? 'Requested' : 'Not requested'}</p>
          {saved.notes_unreadable ? <p>The saved note could not be read.</p>
            : saved.notes && <p className="whitespace-pre-line">Notes: {saved.notes}</p>}
        </div>
      )}
    </li>
  );
}
