import { triggerAutomation } from '@/lib/email-service';
import { logServerEvent } from '@/lib/server-logger';

function money(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

async function send(
  event: string,
  trigger: Parameters<typeof triggerAutomation>[0],
  clientId: string,
  variables: Record<string, string>,
  context?: Record<string, string>,
): Promise<void> {
  // A failed email must never undo or fail the payment action it reports.
  try {
    await triggerAutomation(trigger, clientId, variables, context);
  } catch (error) {
    logServerEvent({ level: 'error', event: `server.lib.payments.${event}_email_failed`, error });
  }
}

export function notifyAuthorizationReceived(clientId: string, last4: string): Promise<void> {
  return send('authorization_received', 'bank_authorization_received', clientId, { account_last4: last4 });
}

export function notifyAuthorizationRevoked(clientId: string, last4: string): Promise<void> {
  return send('authorization_revoked', 'bank_authorization_revoked', clientId, { account_last4: last4 });
}

export function notifyPaymentSettled(clientId: string, invoiceId: string, invoiceNumber: string, amountCents: number): Promise<void> {
  return send('payment_settled', 'payment_settled', clientId, { invoice_number: invoiceNumber, amount: money(amountCents) }, { invoice_id: invoiceId });
}

/** `earliestRetryDate` is an ISO date, or null when the return cannot be retried and the client must re-authorize. */
export function notifyPaymentReturned(
  clientId: string,
  invoiceId: string,
  invoiceNumber: string,
  amountCents: number,
  reasonLabel: string,
  earliestRetryDate: string | null,
): Promise<void> {
  return send('payment_returned', 'payment_returned', clientId, {
    invoice_number: invoiceNumber,
    amount: money(amountCents),
    reason: reasonLabel,
    earliest_retry_date: earliestRetryDate ?? 'not scheduled: please update your bank account in your client portal',
  }, { invoice_id: invoiceId });
}
