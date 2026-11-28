'use client';

import * as React from 'react';
import { ChevronDown, Receipt } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/Card';
import { formatCurrency } from '@/lib/format';
import { lastFour } from '@/lib/account-mask';
import type { PortalInvoice } from '@/lib/portal-invoices';

type Line = PortalInvoice['lines'][number];

// Report and issue dates are calendar dates stored at midnight UTC; format in UTC so US viewers do not see the day before.
function formatDate(value: string): string {
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(value));
}

const STATUS_LABEL: Record<PortalInvoice['status'], string> = {
  pending: 'Pending',
  paid: 'Paid',
  refunded: 'Refunded',
};

function proofText(proof: NonNullable<Line['proof']>): string {
  if (proof.kind === 'bureau_letter') {
    return proof.letterName ? `Proof: bureau letter ${proof.letterName}` : 'Proof: bureau letter';
  }
  if (!proof.beforeReportDate || !proof.afterReportDate) {
    return proof.beforeReportDate || proof.afterReportDate ? 'Proof pending verification' : 'Proof on file';
  }
  return `Before: on your report dated ${formatDate(proof.beforeReportDate)} · After: not on your report dated ${formatDate(proof.afterReportDate)}`;
}

function InvoiceLine({ line, id }: { line: Line; id: string }) {
  const [open, setOpen] = React.useState(false);
  const panelId = `${id}-details`;
  const digits = lastFour(line.accountNumberMasked);
  return (
    <li className="border-t border-border first:border-t-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center justify-between gap-3 py-3 text-left text-sm"
      >
        <span className="flex items-center gap-2 text-foreground">
          <ChevronDown aria-hidden="true" className={`h-4 w-4 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
          {line.description}
        </span>
        <span className="shrink-0 font-medium tabular-nums text-foreground">{formatCurrency(line.amountCents)}</span>
      </button>
      <div id={panelId} hidden={!open} className="space-y-1 pb-3 pl-6 text-xs text-muted-foreground">
        {digits && <p>Account ending {digits}</p>}
        {line.proof && <p>{proofText(line.proof)}</p>}
        {!digits && !line.proof && <p>No further details for this line.</p>}
      </div>
    </li>
  );
}

export default function PortalInvoices() {
  const [invoices, setInvoices] = React.useState<PortalInvoice[]>([]);

  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch('/api/portal/invoices');
        if (!response.ok) return;
        const data = (await response.json()) as { invoices?: PortalInvoice[] };
        if (!cancelled) setInvoices(data.invoices ?? []);
      } catch {
        // Invoices are supplementary; the rest of the portal keeps working without them.
      }
    })();
    return () => { cancelled = true; };
  }, []);

  if (invoices.length === 0) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-xl">
          <Receipt className="h-5 w-5 text-secondary" aria-hidden="true" />
          Invoices
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-6">
        {invoices.map((invoice) => (
          <section key={invoice.invoiceNumber} aria-label={`Invoice ${invoice.invoiceNumber}`}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-sm font-semibold text-foreground">{invoice.invoiceNumber}</h3>
              <span className="text-xs text-muted-foreground">{STATUS_LABEL[invoice.status]} · Issued {formatDate(invoice.issuedAt)}</span>
            </div>
            <dl className="mt-2 flex gap-6 text-sm">
              <div><dt className="text-xs text-muted-foreground">Total</dt><dd className="tabular-nums">{formatCurrency(invoice.totalCents)}</dd></div>
              {invoice.status !== 'refunded' && (
                <div><dt className="text-xs text-muted-foreground">Balance</dt><dd className="tabular-nums">{formatCurrency(invoice.balanceCents)}</dd></div>
              )}
            </dl>
            <ul className="mt-2">
              {invoice.lines.map((line, index) => (
                <InvoiceLine key={index} id={`${invoice.invoiceNumber}-${index}`} line={line} />
              ))}
            </ul>
          </section>
        ))}
      </CardContent>
    </Card>
  );
}
