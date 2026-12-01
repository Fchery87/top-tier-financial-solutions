'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, Plus, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card';
import { Dialog } from '@/components/ui/Dialog';
import { Input } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/Textarea';
import { ScoreTrendChart, type ScoreMarker } from '@/components/workspace/ScoreTrendChart';
import { averageOf } from '@/lib/manual-scores';

export interface ScoreRow {
  id: string;
  score_transunion: number | null;
  score_experian: number | null;
  score_equifax: number | null;
  average_score: number | null;
  source: string;
  notes: string | null;
  recorded_at: string | null;
}

interface ScoresTabProps {
  clientId: string;
  /** Computed on the server from clients:write. The APIs enforce it regardless. */
  canWrite: boolean;
  history: ScoreRow[];
  markers: ScoreMarker[];
}

const isManual = (row: ScoreRow) => row.source === 'manual_entry';
const dayOf = (value: string | null) => (value ? value.slice(0, 10) : '—');
const show = (value: number | null) => (value === null ? '—' : String(value));
/** The viewer's own calendar date (not UTC), so an evening in the US never defaults to tomorrow. */
export function localToday(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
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

export function ScoresTab({ clientId, canWrite, history, markers }: ScoresTabProps) {
  const router = useRouter();
  const base = `/api/workspace/clients/${clientId}/scores`;
  const [adding, setAdding] = React.useState(false);
  const [deleteTarget, setDeleteTarget] = React.useState<ScoreRow | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [form, setForm] = React.useState({ recordedOn: localToday(), transunion: '', experian: '', equifax: '', sourceLabel: '', note: '' });

  const rows = [...history].sort((a, b) => (b.recorded_at ?? '').localeCompare(a.recorded_at ?? ''));
  const series = [...history]
    .map((row) => ({
      recorded_at: row.recorded_at,
      avg: row.average_score ?? averageOf([row.score_transunion, row.score_experian, row.score_equifax]),
    }))
    .filter((row): row is { recorded_at: string; avg: number } => row.recorded_at !== null && row.avg !== null)
    .sort((a, b) => a.recorded_at.localeCompare(b.recorded_at))
    .map((row) => ({ date: dayOf(row.recorded_at), avgScore: row.avg }));

  const entered = [form.transunion, form.experian, form.equifax].map((value) => (value.trim() === '' ? undefined : Number(value)));
  const hasScore = entered.some((value) => value !== undefined);
  const canSubmit = hasScore && form.sourceLabel.trim().length > 0 && !busy;

  function openAdd() {
    setForm((current) => ({ ...current, recordedOn: localToday() }));
    setAdding(true);
  }

  function close() {
    setAdding(false);
    setDeleteTarget(null);
    setError(null);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const [transunion, experian, equifax] = entered;
    try {
      const response = await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recordedOn: form.recordedOn, transunion, experian, equifax,
          sourceLabel: form.sourceLabel.trim(), note: form.note.trim() || undefined,
        }),
      });
      if (response.ok) {
        close();
        setForm({ recordedOn: localToday(), transunion: '', experian: '', equifax: '', sourceLabel: '', note: '' });
        router.refresh();
        return;
      }
      setError(await errorMessage(response, 'Could not save the scores. Check the values and try again.'));
    } catch {
      setError('Could not save the scores. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`${base}/${deleteTarget.id}`, { method: 'DELETE' });
      if (response.ok) {
        close();
        router.refresh();
        return;
      }
      setError(await errorMessage(response, 'Could not delete this entry.'));
    } catch {
      setError('Could not delete this entry. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  const field = (id: string, label: string, key: 'transunion' | 'experian' | 'equifax') => (
    <div className="space-y-1">
      <label htmlFor={id} className="text-sm font-medium">{label}</label>
      <Input id={id} type="number" inputMode="numeric" min={300} max={850} step={1} value={form[key]}
        onChange={(event) => setForm((current) => ({ ...current, [key]: event.target.value }))} />
    </div>
  );

  return (
    <div className="space-y-6">
      <ScoreTrendChart series={series} markers={markers} />

      <Card className="bg-card border border-border">
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <CardTitle className="text-sm font-semibold">Score history</CardTitle>
              <CardDescription>Imported from credit reports or entered by staff. Manual entries are never shown to the client.</CardDescription>
            </div>
            {canWrite && (
              <Button size="sm" onClick={openAdd}>
                <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
                Add scores
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent>
          {rows.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">No score history yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[560px] text-left text-sm">
                <caption className="sr-only">Credit score history, newest first</caption>
                <thead>
                  <tr className="border-b border-border text-xs text-muted-foreground">
                    <th scope="col" className="py-2 pr-3 font-medium">Date</th>
                    <th scope="col" className="py-2 pr-3 font-medium">TU</th>
                    <th scope="col" className="py-2 pr-3 font-medium">EX</th>
                    <th scope="col" className="py-2 pr-3 font-medium">EQ</th>
                    <th scope="col" className="py-2 pr-3 font-medium">Average</th>
                    <th scope="col" className="py-2 pr-3 font-medium">Source</th>
                    <th scope="col" className="py-2 pr-3 font-medium">Note</th>
                    <th scope="col" className="py-2 font-medium"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id} className="border-b border-border/50 align-top">
                      <td className="py-2 pr-3 tabular-nums">{dayOf(row.recorded_at)}</td>
                      <td className="py-2 pr-3 tabular-nums">{show(row.score_transunion)}</td>
                      <td className="py-2 pr-3 tabular-nums">{show(row.score_experian)}</td>
                      <td className="py-2 pr-3 tabular-nums">{show(row.score_equifax)}</td>
                      <td className="py-2 pr-3 tabular-nums">
                        {show(row.average_score ?? averageOf([row.score_transunion, row.score_experian, row.score_equifax]))}
                      </td>
                      <td className="py-2 pr-3"><Badge variant={isManual(row) ? 'warning' : 'info'}>{isManual(row) ? 'Manual' : 'Import'}</Badge></td>
                      <td className="max-w-[16rem] break-words py-2 pr-3 text-muted-foreground">{row.notes ?? ''}</td>
                      <td className="py-2">
                        {canWrite && isManual(row) && (
                          <Button variant="ghost" size="sm" onClick={() => { setError(null); setDeleteTarget(row); }}
                            aria-label={`Delete manual entry from ${dayOf(row.recorded_at)}`}>
                            <Trash2 className="h-4 w-4" aria-hidden="true" />
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={adding} onClose={close} title="Add scores" description="Record scores from a source outside the credit report import."
        footer={(
          <>
            <Button variant="outline" onClick={close} disabled={busy}>Cancel</Button>
            <Button type="submit" form="manual-score-form" disabled={!canSubmit}>
              {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden="true" />}
              Save scores
            </Button>
          </>
        )}>
        <form id="manual-score-form" onSubmit={submit} className="space-y-3">
          <div className="space-y-1">
            <label htmlFor="score-date" className="text-sm font-medium">Date</label>
            <Input id="score-date" type="date" max={localToday()} required value={form.recordedOn}
              onChange={(event) => setForm((current) => ({ ...current, recordedOn: event.target.value }))} />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {field('score-tu', 'TransUnion', 'transunion')}
            {field('score-ex', 'Experian', 'experian')}
            {field('score-eq', 'Equifax', 'equifax')}
          </div>
          <p className="text-xs text-muted-foreground">Enter at least one score from 300 to 850.</p>
          <div className="space-y-1">
            <label htmlFor="score-source" className="text-sm font-medium">Source</label>
            <Input id="score-source" maxLength={80} placeholder="Client's monitoring app" value={form.sourceLabel}
              onChange={(event) => setForm((current) => ({ ...current, sourceLabel: event.target.value }))} />
          </div>
          <div className="space-y-1">
            <label htmlFor="score-note" className="text-sm font-medium">Note (optional)</label>
            <Textarea id="score-note" maxLength={500} value={form.note}
              onChange={(event) => setForm((current) => ({ ...current, note: event.target.value }))} />
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </form>
      </Dialog>

      <Dialog open={deleteTarget !== null} onClose={close} title="Delete manual entry?"
        description="This removes the entry from the history. Imported scores cannot be deleted."
        footer={(
          <>
            <Button variant="outline" onClick={close} disabled={busy}>Cancel</Button>
            <Button variant="destructive" onClick={confirmDelete} disabled={busy}>
              {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden="true" />}
              Delete entry
            </Button>
          </>
        )}>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </Dialog>
    </div>
  );
}
