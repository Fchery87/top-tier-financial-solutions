'use client';

import * as React from 'react';
import { Loader2, Tags } from 'lucide-react';
import { toast } from 'sonner';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Badge, type BadgeVariant } from '@/components/ui/Badge';
import { Dialog } from '@/components/workspace/client-detail/billing/Dialog';
import {
  activateFeeSchedule,
  createFeeSchedule,
  describeError,
  loadFeeSchedules,
  updateFeeSchedule,
  type FeeScheduleDto,
} from '@/components/workspace/client-detail/billing/api';
import { ITEM_TYPE_LABEL, type FeePrices } from '@/lib/fee-terms';
import { formatCurrency } from '@/lib/format';
import type { NegativeItemType } from '@/db/schema';

const TYPES = Object.keys(ITEM_TYPE_LABEL).filter((type) => type !== 'other') as NegativeItemType[];
const toDollars = (cents: number | undefined) => (cents === undefined ? '' : (cents / 100).toFixed(2));

/** Whole cents from a dollar string with up to two decimals, or null when it is not a positive amount. */
function parseDollars(value: string): number | null {
  if (!/^\d+(\.\d{1,2})?$/.test(value.trim())) return null;
  const cents = Math.round(Number(value) * 100);
  return cents > 0 ? cents : null;
}

type Row = { key: string; label: string; required: boolean };
const ROWS: Row[] = [
  ...TYPES.map((type) => ({ key: type, label: `${ITEM_TYPE_LABEL[type]} (per bureau)`, required: false })),
  { key: 'other', label: 'Any other item (per bureau)', required: true },
  { key: 'credit_audit', label: 'Credit audit', required: false },
];

function initialValues(prices: FeePrices | undefined): Record<string, string> {
  const values: Record<string, string> = {};
  for (const row of ROWS) {
    values[row.key] = row.key === 'credit_audit'
      ? toDollars(prices?.credit_audit)
      : toDollars((prices?.deletion as Record<string, number | undefined> | undefined)?.[row.key]);
  }
  return values;
}

/** Converts the form to prices, or returns the first problem found. */
function toPrices(values: Record<string, string>): { prices: FeePrices } | { error: string } {
  const deletion: Record<string, number> = {};
  let creditAudit: number | undefined;
  for (const row of ROWS) {
    const raw = (values[row.key] ?? '').trim();
    if (!raw) {
      if (row.required) return { error: `Enter a price for "${row.label}".` };
      continue;
    }
    const cents = parseDollars(raw);
    if (cents === null) return { error: `"${row.label}" must be a dollar amount above zero, with at most two decimals.` };
    if (row.key === 'credit_audit') creditAudit = cents;
    else deletion[row.key] = cents;
  }
  return { prices: { deletion, ...(creditAudit !== undefined ? { credit_audit: creditAudit } : {}) } as FeePrices };
}

const STATUS: Record<string, { label: string; variant: BadgeVariant }> = {
  draft: { label: 'Draft', variant: 'warning' },
  active: { label: 'Active', variant: 'success' },
  retired: { label: 'Retired', variant: 'default' },
};

type Editing = { mode: 'new'; name: string; values: Record<string, string> } | { mode: 'edit'; schedule: FeeScheduleDto; values: Record<string, string> };

/** Billing price list versions. Renders nothing for staff without the billing:system capability. */
export function FeeScheduleEditor() {
  const [schedules, setSchedules] = React.useState<FeeScheduleDto[] | null>(null);
  const [allowed, setAllowed] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [editing, setEditing] = React.useState<Editing | null>(null);
  const [activating, setActivating] = React.useState<FeeScheduleDto | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    const result = await loadFeeSchedules();
    if (result.ok) {
      setSchedules(result.data.schedules);
      setLoadError(null);
    } else if (result.status === 403) {
      setAllowed(false);
    } else {
      setLoadError(describeError(result.body));
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  if (!allowed) return null;

  const active = schedules?.find((schedule) => schedule.status === 'active');
  const closeEditor = () => {
    setEditing(null);
    setError(null);
  };

  const openNew = () => {
    setError(null);
    setEditing({ mode: 'new', name: `Price list ${new Date().getFullYear()}`, values: initialValues(active?.prices) });
  };

  const save = async () => {
    if (!editing) return;
    const converted = toPrices(editing.values);
    if ('error' in converted) return setError(converted.error);
    const name = editing.mode === 'new' ? editing.name.trim() : editing.schedule.name;
    if (!name) return setError('Give this version a name.');
    setBusy(true);
    setError(null);
    try {
      const result = editing.mode === 'new'
        ? await createFeeSchedule(name, converted.prices)
        : await updateFeeSchedule(editing.schedule.id, converted.prices);
      if (!result.ok) {
        setError(describeError(result.body));
        if (result.status === 409) await load();
        return;
      }
      toast.success('Draft saved. Activate it when you are ready.');
      closeEditor();
      await load();
    } finally {
      setBusy(false);
    }
  };

  const activate = async () => {
    if (!activating) return;
    setBusy(true);
    setError(null);
    try {
      const result = await activateFeeSchedule(activating.id);
      if (!result.ok) {
        setError(describeError(result.body));
        await load();
        return;
      }
      toast.success(`Version ${activating.version} is now the active price list.`);
      setActivating(null);
      await load();
    } finally {
      setBusy(false);
    }
  };

  const setValue = (key: string, value: string) =>
    setEditing((current) => (current ? { ...current, values: { ...current.values, [key]: value } } : current));
  const otherMissing = editing ? (editing.values.other ?? '').trim() === '' : true;

  return (
    <Card className="bg-card border border-border">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div>
          <CardTitle className="flex items-center gap-2 text-sm font-semibold">
            <Tags className="h-4 w-4 text-secondary" />
            Billing prices
          </CardTitle>
          <CardDescription>The standard per-deletion price list. Clients who already signed keep their prices.</CardDescription>
        </div>
        <Button onClick={openNew} disabled={schedules === null}>New version</Button>
      </CardHeader>
      <CardContent className="space-y-3">
        {schedules === null && !loadError && <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-label="Loading price lists" />}
        {loadError && <p role="alert" className="text-sm text-destructive">{loadError}</p>}
        {schedules?.length === 0 && <p className="text-sm text-muted-foreground">No price list yet. Create the first version to start billing per deletion.</p>}
        {schedules?.map((schedule) => {
          const badge = STATUS[schedule.status] ?? { label: schedule.status, variant: 'default' as BadgeVariant };
          const deletion = schedule.prices.deletion as Record<string, number | undefined>;
          return (
            <div key={schedule.id} className="rounded-lg border border-border p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium">Version {schedule.version}</span>
                  <span className="text-sm text-muted-foreground">{schedule.name}</span>
                  <Badge variant={badge.variant}>{badge.label}</Badge>
                </div>
                {schedule.status === 'draft' && (
                  <div className="flex gap-2">
                    <Button variant="outline" size="sm" onClick={() => { setError(null); setEditing({ mode: 'edit', schedule, values: initialValues(schedule.prices) }); }}>Edit draft</Button>
                    <Button size="sm" onClick={() => { setError(null); setActivating(schedule); }}>Activate</Button>
                  </div>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                {ROWS.filter((row) => row.key !== 'credit_audit' && deletion[row.key] !== undefined)
                  .map((row) => `${ITEM_TYPE_LABEL[row.key as NegativeItemType]} ${formatCurrency(deletion[row.key]!)}`)
                  .join(' · ')}
                {schedule.prices.credit_audit !== undefined && ` · Credit audit ${formatCurrency(schedule.prices.credit_audit)}`}
              </p>
            </div>
          );
        })}
      </CardContent>

      {editing && (
        <Dialog
          size="lg"
          title={editing.mode === 'new' ? 'New price list version' : `Edit draft, version ${editing.schedule.version}`}
          description="Prices are per bureau, in dollars. Leave a specific type blank to use the 'Any other item' price."
          onClose={closeEditor}
        >
          {editing.mode === 'new' && (
            <div className="space-y-1">
              <label htmlFor="fee-schedule-name" className="text-sm font-medium">Version name</label>
              <Input id="fee-schedule-name" value={editing.name} onChange={(event) => setEditing({ ...editing, name: event.target.value })} />
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            {ROWS.map((row) => (
              <div key={row.key} className="space-y-1">
                <label htmlFor={`schedule-${row.key}`} className="text-sm font-medium">{row.label}</label>
                <Input id={`schedule-${row.key}`} inputMode="decimal" value={editing.values[row.key] ?? ''} onChange={(event) => setValue(row.key, event.target.value)} />
              </div>
            ))}
          </div>
          {otherMissing && <p className="text-xs text-muted-foreground">Enter an &quot;Any other item&quot; price. It covers every item type without its own price.</p>}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex gap-2 pt-2">
            <Button variant="outline" className="flex-1" onClick={closeEditor}>Cancel</Button>
            <Button className="flex-1" onClick={() => void save()} disabled={busy || otherMissing}>
              {busy && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
              Save draft
            </Button>
          </div>
        </Dialog>
      )}

      {activating && (
        <Dialog
          title={`Activate version ${activating.version}?`}
          description="This becomes the standard price list for new clients. Clients who already signed keep their prices."
          onClose={() => { setActivating(null); setError(null); }}
        >
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex gap-2 pt-2">
            <Button variant="outline" className="flex-1" onClick={() => { setActivating(null); setError(null); }}>Cancel</Button>
            <Button className="flex-1" onClick={() => void activate()} disabled={busy}>
              {busy && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
              {`Activate version ${activating.version}`}
            </Button>
          </div>
        </Dialog>
      )}
    </Card>
  );
}
