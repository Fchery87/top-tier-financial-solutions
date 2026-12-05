import { eq } from 'drizzle-orm';
import type { db } from '@/db/client';
import { invoicePayments } from '@/db/schema';
import { summarizeInvoice, type InvoiceStatus, type LedgerEntry } from '@/lib/invoice-ledger';

type Executor = Pick<typeof db, 'select'>;

/** The invoice's ledger entries, read from `executor` (the live db, or a transaction holding the invoice lock). */
export async function loadLedgerEntries(executor: Executor, invoiceId: string): Promise<LedgerEntry[]> {
  return executor
    .select({ kind: invoicePayments.kind, amountCents: invoicePayments.amountCents, receivedAt: invoicePayments.receivedAt })
    .from(invoicePayments)
    .where(eq(invoicePayments.invoiceId, invoiceId));
}

/**
 * The one formula for "what is still owed": the ledger summary of the invoice amount minus net payments.
 * Collection charges exactly this; print and deposit refuse when an attempt's frozen amount no longer equals it.
 */
export async function loadOutstandingBalanceCents(
  executor: Executor,
  invoice: { id: string; amount: number; status: string | null },
): Promise<number> {
  const entries = await loadLedgerEntries(executor, invoice.id);
  return summarizeInvoice({ amountCents: invoice.amount, status: (invoice.status ?? 'draft') as InvoiceStatus }, entries).balanceCents;
}
