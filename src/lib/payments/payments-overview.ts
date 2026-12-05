import { desc, eq, inArray } from 'drizzle-orm';
import { db } from '@/db/client';
import { invoices, paymentAttempts } from '@/db/schema';
import { achProcessor } from '@/lib/payments/ach-processor';
import { listMaskedAuthorizations, type MaskedAuthorization } from '@/lib/payments/authorization-store';
import { previewCollection, type PreviewResult } from '@/lib/payments/collect-invoice';
import { getPaymentsConfig } from '@/lib/payments/config';
import type { PaymentMethodKind } from '@/lib/payments/decide-collection';
import { RETURN_REASONS } from '@/lib/payments/return-reasons';

type Preview = { ok: true; holdUntil: string; amountCents: number } | { ok: false; code: string; reason: string };

export type ClientPayments = {
  enabled: boolean;
  achAvailable: boolean;
  holdDays: number;
  returnReasons: Array<{ code: string; label: string; channel: 'ach' | 'demand_draft' }>;
  authorizations: MaskedAuthorization[];
  invoices: Array<{
    invoiceId: string;
    invoiceNumber: string;
    status: string;
    amountCents: number;
    balanceCents: number | null;
    issuedAt: string | null;
    attempts: Array<{ id: string; method: PaymentMethodKind; status: string; amountCents: number; attemptNumber: number; holdUntil: string; initiatedAt: string; returnCode: string | null; printFileOpened: boolean }>;
    collect: { demand_draft: Preview; ach: Preview };
  }>;
};

function toPreview(result: PreviewResult): Preview {
  return result.result === 'ok'
    ? { ok: true, holdUntil: result.holdUntil.toISOString(), amountCents: result.amountCents }
    : { ok: false, code: result.code, reason: result.reason };
}

/** No account or routing number ever appears here; screens get last4 only. */
export async function loadClientPayments(clientId: string, now: Date): Promise<ClientPayments> {
  const config = await getPaymentsConfig();
  const invoiceRows = await db
    .select({ id: invoices.id, invoiceNumber: invoices.invoiceNumber, status: invoices.status, amount: invoices.amount, issuedAt: invoices.issuedAt })
    .from(invoices)
    .where(eq(invoices.clientId, clientId))
    .orderBy(desc(invoices.createdAt));
  const ids = invoiceRows.map((row) => row.id);
  const attemptRows = ids.length === 0 ? [] : await db
    .select({
      id: paymentAttempts.id, invoiceId: paymentAttempts.invoiceId, method: paymentAttempts.method, status: paymentAttempts.status,
      amountCents: paymentAttempts.amountCents, attemptNumber: paymentAttempts.attemptNumber, holdUntil: paymentAttempts.holdUntil,
      initiatedAt: paymentAttempts.initiatedAt, returnCode: paymentAttempts.returnCode, revealOpenedAt: paymentAttempts.revealOpenedAt,
    })
    .from(paymentAttempts)
    .where(inArray(paymentAttempts.invoiceId, ids))
    .orderBy(desc(paymentAttempts.initiatedAt));

  const authorizations = await listMaskedAuthorizations(clientId);
  const shown = invoiceRows.filter((row) => row.status === 'pending' || attemptRows.some((attempt) => attempt.invoiceId === row.id));

  const out: ClientPayments['invoices'] = [];
  for (const row of shown) {
    const notPending: Preview = { ok: false, code: 'INVOICE_NOT_PENDING', reason: 'Only an issued, unpaid invoice can be collected' };
    const isPending = row.status === 'pending';
    const [draft, ach] = isPending
      ? [
          await previewCollection({ invoiceId: row.id, clientId, method: 'demand_draft', now }),
          await previewCollection({ invoiceId: row.id, clientId, method: 'ach', now }),
        ]
      : [null, null];
    const draftPreview = draft ? toPreview(draft) : notPending;
    const achPreview = ach ? toPreview(ach) : notPending;
    const firstOk = [draftPreview, achPreview].find((preview) => preview.ok);
    out.push({
      invoiceId: row.id,
      invoiceNumber: row.invoiceNumber,
      status: row.status ?? 'draft',
      amountCents: row.amount,
      balanceCents: firstOk && firstOk.ok ? firstOk.amountCents : null,
      issuedAt: row.issuedAt ? row.issuedAt.toISOString() : null,
      attempts: attemptRows
        .filter((attempt) => attempt.invoiceId === row.id)
        .map((attempt) => ({
          id: attempt.id, method: attempt.method, status: attempt.status, amountCents: attempt.amountCents,
          attemptNumber: attempt.attemptNumber, holdUntil: attempt.holdUntil.toISOString(),
          initiatedAt: attempt.initiatedAt.toISOString(), returnCode: attempt.returnCode,
          printFileOpened: attempt.revealOpenedAt != null,
        })),
      collect: { demand_draft: draftPreview, ach: achPreview },
    });
  }

  return {
    enabled: config.enabled && config.payeeName.length > 0,
    achAvailable: achProcessor.configured,
    holdDays: config.holdDays,
    returnReasons: RETURN_REASONS.map(({ code, label, channel }) => ({ code, label, channel })),
    authorizations,
    invoices: out,
  };
}
