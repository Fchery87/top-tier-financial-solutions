import { randomUUID } from 'crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { bankAuthorizations, invoices, paymentAttempts, paymentAuditLog } from '@/db/schema';
import { decrypt } from '@/lib/encryption';
import { getPaymentsConfig } from '@/lib/payments/config';
import type { DraftPrintData } from '@/lib/payments/draft-render';
import { loadOutstandingBalanceCents } from '@/lib/payments/invoice-balance';

export const REVEAL_WINDOW_MS = 15 * 60 * 1000;

type Common = { attemptId: string; clientId: string; actorUserId: string; ipAddress: string | null; now: Date };
type RefusedCode = 'NOT_FOUND' | 'WRONG_STATE' | 'AUTHORIZATION_NOT_ACTIVE' | 'PAYMENTS_DISABLED' | 'PAYEE_NOT_CONFIGURED' | 'BALANCE_CHANGED';

export type RevealResult = { result: 'ok' } | { result: 'refused'; code: RefusedCode; reason: string };
export type PrintResult =
  | { result: 'ok'; data: DraftPrintData }
  | { result: 'refused'; code: RefusedCode | 'REVEAL_NOT_OPEN'; reason: string };

async function load(attemptId: string, clientId: string) {
  const [row] = await db
    .select({
      id: paymentAttempts.id,
      invoiceId: paymentAttempts.invoiceId,
      method: paymentAttempts.method,
      status: paymentAttempts.status,
      amountCents: paymentAttempts.amountCents,
      revealOpenedAt: paymentAttempts.revealOpenedAt,
      invoiceNumber: invoices.invoiceNumber,
      invoiceStatus: invoices.status,
      invoiceAmount: invoices.amount,
      authStatus: bankAuthorizations.status,
      routingNumber: bankAuthorizations.routingNumber,
      accountNumberEncrypted: bankAuthorizations.accountNumberEncrypted,
      signerName: bankAuthorizations.signerName,
    })
    .from(paymentAttempts)
    .innerJoin(invoices, eq(invoices.id, paymentAttempts.invoiceId))
    .innerJoin(bankAuthorizations, eq(bankAuthorizations.id, paymentAttempts.authorizationId))
    .where(and(eq(paymentAttempts.id, attemptId), eq(paymentAttempts.clientId, clientId)))
    .limit(1);
  return row ?? null;
}

type Loaded = NonNullable<Awaited<ReturnType<typeof load>>>;

/**
 * The shared checks for opening and viewing. Returns a refusal, or null when printing is allowed.
 * Only a pending (not yet deposited) attempt prints: once deposited, no second paper draft can be made.
 */
async function eligibility(row: Loaded | null): Promise<Extract<RevealResult, { result: 'refused' }> | null> {
  if (!row) return { result: 'refused', code: 'NOT_FOUND', reason: 'Attempt not found' };
  if (row.method !== 'demand_draft' || row.status !== 'pending') {
    return { result: 'refused', code: 'WRONG_STATE', reason: 'Only a demand-draft attempt that is not yet deposited has a print file' };
  }
  if (row.invoiceStatus !== 'pending') {
    return { result: 'refused', code: 'WRONG_STATE', reason: 'The invoice is no longer open for collection' };
  }
  if (row.authStatus !== 'active') {
    return { result: 'refused', code: 'AUTHORIZATION_NOT_ACTIVE', reason: 'The client revoked or replaced this authorization' };
  }
  const config = await getPaymentsConfig();
  if (!config.enabled) return { result: 'refused', code: 'PAYMENTS_DISABLED', reason: 'Payments are turned off' };
  if (!config.payeeName) return { result: 'refused', code: 'PAYEE_NOT_CONFIGURED', reason: 'Set the payee name in settings before printing drafts' };
  // A manual payment recorded after the attempt was created would make this draft overcharge.
  const balanceCents = await loadOutstandingBalanceCents(db, { id: row.invoiceId, amount: row.invoiceAmount, status: row.invoiceStatus });
  if (balanceCents !== row.amountCents) {
    return {
      result: 'refused',
      code: 'BALANCE_CHANGED',
      reason: 'The invoice balance changed since this attempt was created. Cancel the attempt and collect again',
    };
  }
  return null;
}

function audit(row: Loaded, clientId: string, action: string, input: Common) {
  return db.insert(paymentAuditLog).values({
    id: randomUUID(),
    clientId,
    invoiceId: row.invoiceId,
    action,
    details: JSON.stringify({ attempt_id: row.id }),
    performedById: input.actorUserId,
    ipAddress: input.ipAddress,
    createdAt: input.now,
  });
}

export async function openDraftReveal(input: Common): Promise<RevealResult> {
  const row = await load(input.attemptId, input.clientId);
  const refusal = await eligibility(row);
  if (refusal) return refusal;
  await db.update(paymentAttempts).set({ revealOpenedAt: input.now, updatedAt: input.now }).where(eq(paymentAttempts.id, input.attemptId));
  await audit(row!, input.clientId, 'bank_details_reveal_opened', input);
  return { result: 'ok' };
}

export async function loadDraftPrintData(input: Common & { actorEmail: string }): Promise<PrintResult> {
  const row = await load(input.attemptId, input.clientId);
  const refusal = await eligibility(row);
  if (refusal) return refusal;
  const attempt = row!;

  const opened = attempt.revealOpenedAt;
  if (!opened || input.now.getTime() - opened.getTime() > REVEAL_WINDOW_MS) {
    return { result: 'refused', code: 'REVEAL_NOT_OPEN', reason: 'The print window has closed. Open the print file again' };
  }

  const accountNumber = decrypt(attempt.accountNumberEncrypted);
  if (!accountNumber) return { result: 'refused', code: 'WRONG_STATE', reason: 'The stored account number could not be read' };

  const config = await getPaymentsConfig();
  await audit(attempt, input.clientId, 'draft_print_file_viewed', input);
  return {
    result: 'ok',
    data: {
      payeeName: config.payeeName,
      signerName: attempt.signerName,
      routingNumber: attempt.routingNumber,
      accountNumber,
      amountCents: attempt.amountCents,
      invoiceNumber: attempt.invoiceNumber,
      attemptId: attempt.id,
      printedBy: input.actorEmail,
      printedAt: input.now,
    },
  };
}
