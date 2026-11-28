'use client';

import * as React from 'react';
import { Loader2, Tags } from 'lucide-react';
import { toast } from 'sonner';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Badge } from '@/components/ui/Badge';
import { formatCurrency } from '@/lib/format';
import { ITEM_TYPE_LABEL, type FeePrices } from '@/lib/fee-terms';
import type { NegativeItemType } from '@/db/schema';
import { Dialog } from './Dialog';
import { createFeeTerms, describeError, reviseFeeTerms, saveFeeTerms, type FeeTermsDto } from './api';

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

function initialValues(prices: FeePrices): Record<string, string> {
  const values: Record<string, string> = {};
  for (const row of ROWS) {
    values[row.key] = row.key === 'credit_audit' ? toDollars(prices.credit_audit) : toDollars((prices.deletion as Record<string, number | undefined>)[row.key]);
  }
  return values;
}

export function FeeTermsPanel({ clientId, engagementId, terms, onChanged }: {
  clientId: string;
  engagementId: string;
  terms: FeeTermsDto | null;
  onChanged: () => void | Promise<void>;
}) {
  const [values, setValues] = React.useState<Record<string, string>>(() => (terms ? initialValues(terms.prices) : {}));
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [confirmingRevise, setConfirmingRevise] = React.useState(false);

  React.useEffect(() => {
    if (terms) setValues(initialValues(terms.prices));
  }, [terms]);

  const run = async (action: () => Promise<{ ok: boolean; message?: string }>, success: string) => {
    setBusy(true);
    setError(null);
    try {
      const outcome = await action();
      if (!outcome.ok) {
        setError(outcome.message ?? 'Something went wrong. Try again.');
        return;
      }
      toast.success(success);
      await onChanged();
    } finally {
      setBusy(false);
    }
  };

  const call = async (request: () => ReturnType<typeof createFeeTerms>) => {
    const result = await request();
    return result.ok ? { ok: true } : { ok: false, message: describeError(result.body) };
  };

  const save = () => {
    const deletion: Record<string, number> = {};
    let creditAudit: number | undefined;
    for (const row of ROWS) {
      const raw = (values[row.key] ?? '').trim();
      if (!raw) {
        if (row.required) return setError(`Enter a price for "${row.label}".`);
        continue;
      }
      const cents = parseDollars(raw);
      if (cents === null) return setError(`"${row.label}" must be a dollar amount above zero, with at most two decimals.`);
      if (row.key === 'credit_audit') creditAudit = cents;
      else deletion[row.key] = cents;
    }
    const prices = { deletion, ...(creditAudit !== undefined ? { credit_audit: creditAudit } : {}) } as FeePrices;
    void run(async () => {
      const result = await saveFeeTerms(clientId, engagementId, prices);
      return result.ok ? { ok: true } : { ok: false, message: describeError(result.body) };
    }, 'Prices saved');
  };

  const locked = terms?.status === 'locked';
  const visibleRows = locked ? ROWS.filter((row) => (values[row.key] ?? '') !== '') : ROWS;

  return (
    <Card className="bg-card border border-border">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div>
          <CardTitle className="flex items-center gap-2 text-sm font-semibold">
            <Tags className="h-4 w-4 text-secondary" />
            Fee terms
          </CardTitle>
          <CardDescription>What this client pays for each verified deletion, per bureau.</CardDescription>
        </div>
        {terms && <Badge variant={locked ? 'success' : 'warning'}>{locked ? 'Locked at signing' : 'Draft'}</Badge>}
      </CardHeader>
      <CardContent className="space-y-4">
        {!terms ? (
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-sm text-muted-foreground">No fee terms yet. Prices are copied from the current standard price list and can be edited before the agreement is sent.</p>
            <Button disabled={busy} onClick={() => void run(() => call(() => createFeeTerms(clientId, engagementId)), 'Fee terms created')}>
              {busy && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
              Create from standard price list
            </Button>
          </div>
        ) : locked ? (
          <>
            <dl className="divide-y divide-border text-sm">
              {visibleRows.map((row) => (
                <div key={row.key} className="flex justify-between gap-3 py-2">
                  <dt>{row.label}</dt>
                  <dd className="font-medium">{values[row.key] ? formatCurrency(parseDollars(values[row.key]) ?? 0) : '—'}</dd>
                </div>
              ))}
            </dl>
            <div className="flex justify-end">
              <Button variant="outline" disabled={busy} onClick={() => setConfirmingRevise(true)}>
                {busy && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
                Revise prices (new agreement)
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              {visibleRows.map((row) => (
                <div key={row.key} className="space-y-1">
                  <label htmlFor={`fee-${row.key}`} className="text-sm font-medium">{row.label}</label>
                  <Input
                    id={`fee-${row.key}`}
                    inputMode="decimal"
                    value={values[row.key] ?? ''}
                    onChange={(event) => setValues({ ...values, [row.key]: event.target.value })}
                  />
                </div>
              ))}
            </div>
            <div className="flex justify-end">
              <Button onClick={save} disabled={busy}>
                {busy && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
                Save prices
              </Button>
            </div>
          </>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </CardContent>
      {confirmingRevise && (
        <Dialog
          title="Revise prices?"
          description="The locked prices are superseded by a new draft. New detections and bureau letter charges are blocked until the client signs the new agreement."
          onClose={() => setConfirmingRevise(false)}
        >
          <div className="flex gap-2 pt-2">
            <Button variant="outline" className="flex-1" onClick={() => setConfirmingRevise(false)}>Cancel</Button>
            <Button
              className="flex-1"
              disabled={busy}
              onClick={() => {
                setConfirmingRevise(false);
                void run(() => call(() => reviseFeeTerms(clientId, engagementId)), 'A new draft was started. It needs a new agreement.');
              }}
            >
              Supersede locked prices
            </Button>
          </div>
        </Dialog>
      )}
    </Card>
  );
}
