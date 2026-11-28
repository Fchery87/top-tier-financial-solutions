'use client';

import * as React from 'react';
import { Loader2, Receipt } from 'lucide-react';
import { toast } from 'sonner';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { formatCurrency } from '@/lib/format';
import { cn } from '@/lib/utils';
import { createRoundInvoice, describeError, issueRoundInvoice, type Charge, type RoundInvoice } from './api';

const money = (cents: number) => (cents < 0 ? `−${formatCurrency(-cents)}` : formatCurrency(cents));

export function RoundInvoicesPanel({ clientId, engagementId, charges, invoices, onChanged }: {
  clientId: string;
  engagementId: string;
  charges: Charge[];
  invoices: RoundInvoice[];
  onChanged: () => void | Promise<void>;
}) {
  const [busy, setBusy] = React.useState<string | null>(null);
  const [errors, setErrors] = React.useState<Record<string, string[]>>({});

  const mine = invoices.filter((invoice) => invoice.serviceEngagementId === engagementId);
  const invoicedRounds = new Set(mine.map((invoice) => invoice.disputeRound));
  const unbilled = new Map<number, { count: number; totalCents: number }>();
  for (const charge of charges) {
    if (charge.serviceEngagementId !== engagementId) continue;
    if (charge.status !== 'verified' || charge.invoiceLineItemId || charge.reinsertionFlaggedAt) continue;
    const entry = unbilled.get(charge.disputeRound) ?? { count: 0, totalCents: 0 };
    unbilled.set(charge.disputeRound, { count: entry.count + 1, totalCents: entry.totalCents + charge.amountCents });
  }
  const billable = [...unbilled.entries()].filter(([round]) => !invoicedRounds.has(round)).sort(([a], [b]) => a - b);

  const act = async (key: string, request: () => Promise<{ ok: true } | { ok: false; messages: string[] }>, success: string) => {
    setBusy(key);
    setErrors((current) => ({ ...current, [key]: [] }));
    try {
      const outcome = await request();
      if (!outcome.ok) {
        setErrors((current) => ({ ...current, [key]: outcome.messages }));
        return;
      }
      toast.success(success);
      await onChanged();
    } finally {
      setBusy(null);
    }
  };

  const fail = (body: Parameters<typeof describeError>[0]) => ({ ok: false as const, messages: body.messages?.length ? body.messages : [describeError(body)] });

  return (
    <Card className="bg-card border border-border">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm font-semibold">
          <Receipt className="h-4 w-4 text-secondary" />
          Round invoices
        </CardTitle>
        <CardDescription>One invoice per dispute round. Issuing it confirms the deletions on its lines.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {billable.length === 0 && mine.length === 0 && (
          <p className="text-sm text-muted-foreground text-center py-2">No verified deletions are waiting to be billed.</p>
        )}

        {billable.map(([round, entry]) => {
          const key = `bill-${round}`;
          return (
            <div key={key} className="rounded-md bg-muted/40 px-3 py-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span>
                  Round {round}: {entry.count} {entry.count === 1 ? 'deletion' : 'deletions'} verified, not yet billed
                  <span className="ml-2 font-medium">{formatCurrency(entry.totalCents)}</span>
                </span>
                <Button size="sm" disabled={busy !== null} onClick={() => void act(key, async () => {
                  const result = await createRoundInvoice(clientId, engagementId, round);
                  return result.ok ? { ok: true } : fail(result.body);
                }, `Round ${round} draft created`)}>
                  {busy === key && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
                  Bill round {round}
                </Button>
              </div>
              <ErrorList messages={errors[key]} />
            </div>
          );
        })}

        {mine.map((invoice) => {
          const key = `issue-${invoice.id}`;
          const isDraft = invoice.status === 'draft';
          return (
            <div key={invoice.id} className="rounded-md border border-border p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-medium">
                  <span className="font-mono text-xs">{invoice.invoiceNumber}</span>
                  {invoice.disputeRound !== null && <span className="ml-2">Round {invoice.disputeRound}</span>}
                </p>
                <Badge variant={isDraft ? 'default' : 'warning'} className="capitalize">{invoice.status}</Badge>
              </div>
              <ul className="divide-y divide-border text-sm">
                {invoice.lines.map((line) => {
                  const credit = line.amountCents < 0;
                  return (
                    <li key={line.id} className={cn('flex justify-between gap-3 py-1.5', credit && 'text-success')}>
                      <span className="min-w-0 break-words">{line.description}</span>
                      <span className="shrink-0">{money(line.amountCents)}</span>
                    </li>
                  );
                })}
              </ul>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm">Total <span className="font-semibold">{money(invoice.amountCents)}</span></p>
                {isDraft && (
                  <Button size="sm" disabled={busy !== null} onClick={() => void act(key, async () => {
                    const result = await issueRoundInvoice(invoice.id);
                    return result.ok ? { ok: true } : fail(result.body);
                  }, 'Invoice issued')}>
                    {busy === key && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
                    Issue invoice
                  </Button>
                )}
              </div>
              <ErrorList messages={errors[key]} />
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

function ErrorList({ messages }: { messages?: string[] }) {
  if (!messages || messages.length === 0) return null;
  return (
    <ul role="alert" className="list-disc pl-5 text-sm text-destructive space-y-1">
      {messages.map((message) => <li key={message}>{message}</li>)}
    </ul>
  );
}
