import { randomBytes } from 'crypto';

/** `INV-YYMM-XXXXXXXXXX`; callers retry on the `invoices_invoice_number_unique` violation. */
export function generateInvoiceNumber(now: Date): string {
  const year = now.getUTCFullYear().toString().slice(-2);
  const month = (now.getUTCMonth() + 1).toString().padStart(2, '0');
  return `INV-${year}${month}-${randomBytes(5).toString('hex').toUpperCase()}`;
}

export const INVOICE_NUMBER_ATTEMPTS = 5;
