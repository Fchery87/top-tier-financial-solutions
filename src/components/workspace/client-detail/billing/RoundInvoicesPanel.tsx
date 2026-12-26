'use client';

import * as React from 'react';
import { Loader2, Receipt } from 'lucide-react';
import { toast } from 'sonner';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Textarea } from '@/components/ui/Textarea';
import { formatCurrency } from '@/lib/format';
import { isLateRemovalsInvoice, roundInvoiceLabel } from '@/lib/round-invoice';
import { cn } from '@/lib/utils';
import { createLateRemovalsInvoice, createRoundInvoice, describeError, issueRoundInvoice, voidRoundInvoice, type Charge, type RoundInvoice } from './api';
import { Dialog, Field } from './Dialog';

const money = (cents: number) => (cents < 0 ? `−${formatCurrency(-cents)}` : formatCurrency(cents));
const isLateInvoice = (invoice: RoundInvoice) => invoice.lateRemovals === true || isLateRemovalsInvoice(invoice.disputeRound);

export function RoundInvoicesPanel({ clientId, engagementId, charges, invoices, onChanged }: {
  clientId: string;
  engagementId: string;
  charges: Charge[];
  invoices: RoundInvoice[];
  onChanged: () => void | Promise<void>;
}) {
  const [busy, setBusy] = React.useState<string | null>(null);
  const [errors, setErrors] = React.useState<Record<string, string[]>>({});
  const [voiding, setVoiding] = React.useState<RoundInvoice | null>(null);

  const mine = invoices.filter((invoice) => invoice.serviceEngagementId === engagementId);
  const invoicedRounds = new Set<number>();
  const draftRounds = new Set<number>();
  const issuedRounds = new Set<number>();
  let hasDraftLateInvoice = false;
  for (const invoice of mine) {
    if (invoice.status === 'void') continue;
    if (isLateInvoice(invoice)) {
      if (invoice.status === 'draft') hasDraftLateInvoice = true;
      continue;
    }
    if (invoice.disputeRound !== null && invoice.disputeRound > 0) {
      invoicedRounds.add(invoice.disputeRound);
      if (invoice.status === 'draft') draftRounds.add(invoice.disputeRound);
      else issuedRounds.add(invoice.disputeRound);
    }
  }

  const unbilled = new Map<number, { count: number; totalCents: number }>();
  const waitingOnRoundDraft = new Map<number, number>();
  const lateBillable = { count: 0, totalCents: 0 };
  /** Waiting charges whose own round already has an invoice, draft or issued; a later round's draft also collects them. */
  const carried: Charge[] = [];
  for (const charge of charges) {
    if (charge.serviceEngagementId !== engagementId) continue;
    if (charge.status !== 'verified' || charge.invoiceLineItemId || charge.reinsertionFlaggedAt) continue;
    if (invoicedRounds.has(charge.disputeRound)) carried.push(charge);
    if (issuedRounds.has(charge.disputeRound)) {
      lateBillable.count += 1;
      lateBillable.totalCents += charge.amountCents;
    } else if (draftRounds.has(charge.disputeRound)) {
      waitingOnRoundDraft.set(charge.disputeRound, (waitingOnRoundDraft.get(charge.disputeRound) ?? 0) + 1);
    } else if (!invoicedRounds.has(charge.disputeRound)) {
      const entry = unbilled.get(charge.disputeRound) ?? { count: 0, totalCents: 0 };
      unbilled.set(charge.disputeRound, { count: entry.count + 1, totalCents: entry.totalCents + charge.amountCents });
    }
  }
  const billable = [...unbilled.entries()].sort(([a], [b]) => a - b);
  const draftHints = [...waitingOnRoundDraft.entries()].sort(([a], [b]) => a - b);
  const hasWaitingWork = billable.length > 0 || lateBillable.count > 0 || draftHints.length > 0;

  /** Runs one action; resolves true only when it succeeded, so the void dialog can stay open on a refusal. */
  const act = async (key: string, request: () => Promise<{ ok: true } | { ok: false; messages: string[] }>, success: string): Promise<boolean> => {
    setBusy(key);
    setErrors((current) => ({ ...current, [key]: [] }));
    try {
      const outcome = await request();
      if (!outcome.ok) {
        setErrors((current) => ({ ...current, [key]: outcome.messages }));
        toast.error(outcome.messages.join(' '));
        return false;
      }
      toast.success(success);
      await onChanged();
      return true;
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
        {!hasWaitingWork && mine.length === 0 && (
          <p className="text-sm text-muted-foreground text-center py-2">No verified deletions are waiting to be billed.</p>
        )}

        {billable.map(([round, entry]) => {
          const key = `bill-${round}`;
          const earlier = carried.filter((charge) => charge.disputeRound < round);
          const earlierCents = earlier.reduce((sum, charge) => sum + charge.amountCents, 0);
          return (
            <div key={key} className="rounded-md bg-muted/40 px-3 py-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="min-w-0 break-words">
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
              {earlier.length > 0 && (
                <p className="text-sm text-muted-foreground break-words">
                  Billing round {round} also adds {earlier.length} {earlier.length === 1 ? 'deletion' : 'deletions'} ({formatCurrency(earlierCents)}) verified late in earlier rounds, for {formatCurrency(entry.totalCents + earlierCents)} before any credits.
                </p>
              )}
              <ErrorList messages={errors[key]} />
            </div>
          );
        })}

        {draftHints.map(([round, count]) => (
          <p key={`draft-hint-${round}`} className="rounded-md bg-muted/40 px-3 py-2.5 text-sm text-muted-foreground break-words">
            {count} {count === 1 ? 'deletion was' : 'deletions were'} verified after the Round {round} draft was made. Void that draft and bill Round {round} again to include {count === 1 ? 'it' : 'them'}.
          </p>
        ))}

        {lateBillable.count > 0 && !hasDraftLateInvoice && (
          <div className="rounded-md bg-muted/40 px-3 py-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="min-w-0 break-words">
                Late removals: {lateBillable.count} {lateBillable.count === 1 ? 'deletion' : 'deletions'} verified after their round was billed
                <span className="ml-2 font-medium">{formatCurrency(lateBillable.totalCents)}</span>
              </span>
              <Button size="sm" disabled={busy !== null} onClick={() => void act('bill-late', async () => {
                const result = await createLateRemovalsInvoice(clientId, engagementId);
                return result.ok ? { ok: true } : fail(result.body);
              }, 'Late removals draft created')}>
                {busy === 'bill-late' && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
                Bill late removals
              </Button>
            </div>
            <ErrorList messages={errors['bill-late']} />
          </div>
        )}

        {lateBillable.count > 0 && hasDraftLateInvoice && (
          <p className="rounded-md bg-muted/40 px-3 py-2.5 text-sm text-muted-foreground break-words">
            {lateBillable.count} more {lateBillable.count === 1 ? 'deletion was' : 'deletions were'} verified after their round was billed ({formatCurrency(lateBillable.totalCents)}). Issue or void the current late-removals draft before billing {lateBillable.count === 1 ? 'it' : 'them'}.
          </p>
        )}

        {mine.map((invoice) => {
          const key = `issue-${invoice.id}`;
          const isDraft = invoice.status === 'draft';
          const label = isLateInvoice(invoice) ? 'Late removals' : roundInvoiceLabel(invoice.disputeRound);
          return (
            <div key={invoice.id} className="rounded-md border border-border p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-medium">
                  <span className="font-mono text-xs">{invoice.invoiceNumber}</span>
                  {label && <span className="ml-2">{label}</span>}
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
                  <div className="flex gap-2">
                    <Button size="sm" variant="ghost" className="text-destructive hover:text-destructive" disabled={busy !== null} onClick={() => setVoiding(invoice)}>
                      Void draft
                    </Button>
                    <Button size="sm" disabled={busy !== null} onClick={() => void act(key, async () => {
                      const result = await issueRoundInvoice(invoice.id);
                      return result.ok ? { ok: true } : fail(result.body);
                    }, 'Invoice issued')}>
                      {busy === key && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
                      Issue invoice
                    </Button>
                  </div>
                )}
              </div>
              <ErrorList messages={errors[key]} />
            </div>
          );
        })}
      </CardContent>
      {voiding && (
        <VoidDraftDialog
          invoice={voiding}
          errors={errors[`void-${voiding.id}`]}
          onClose={() => setVoiding(null)}
          onSubmit={async (reason) => {
            const done = await act(`void-${voiding.id}`, async () => {
              const result = await voidRoundInvoice(voiding.id, reason);
              return result.ok ? { ok: true } : fail(result.body);
            }, 'Draft voided; its deletions can be billed again');
            // A refusal keeps the dialog, and the typed reason, open with the error shown inside it.
            if (done) setVoiding(null);
          }}
        />
      )}
    </Card>
  );
}

function VoidDraftDialog({ invoice, errors, onClose, onSubmit }: {
  invoice: RoundInvoice;
  errors?: string[];
  onClose: () => void;
  onSubmit: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);

  const submit = async () => {
    setSubmitting(true);
    try {
      await onSubmit(reason.trim());
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog title="Void draft invoice" description={`${invoice.invoiceNumber} cannot be reopened once voided. Its charges are released so ${isLateInvoice(invoice) ? 'they' : 'the round'} can be billed again.`} onClose={onClose}>
      <Field label="Reason">
        <Textarea value={reason} onChange={(event) => setReason(event.target.value)} />
      </Field>
      <ErrorList messages={errors} />
      <div className="flex gap-2 pt-2">
        <Button variant="outline" className="flex-1" onClick={onClose}>Cancel</Button>
        <Button variant="destructive" className="flex-1" onClick={() => void submit()} disabled={!reason.trim() || submitting}>
          {submitting && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
          Void draft
        </Button>
      </div>
    </Dialog>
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
