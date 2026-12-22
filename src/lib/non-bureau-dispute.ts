import { z } from 'zod';
import { businessDate } from '@/lib/letter-rendering/letter-dates';

export const NON_BUREAU_METHODOLOGIES = [
  'debt_validation',
  'goodwill',
  'pay_for_delete',
  'cease_desist',
  'direct_dispute',
] as const;

export type NonBureauMethodology = (typeof NON_BUREAU_METHODOLOGIES)[number];

const US_STATE_CODES = new Set([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA',
  'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK',
  'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'DC',
]);

export const stateCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .refine(value => US_STATE_CODES.has(value), 'state must be a valid US state code');

export const zipCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{5}(?:-\d{4})?$/, 'zip must be a 5-digit ZIP or ZIP+4');

export const creditorAddressSchema = z.object({
  normalizedName: z.string().trim().min(1).max(200),
  entityType: z.enum(['furnisher', 'collector']),
  street: z.string().trim().min(1).max(300),
  city: z.string().trim().min(1).max(100),
  state: stateCodeSchema,
  zip: zipCodeSchema,
  notes: z.string().trim().max(2000).optional().nullable(),
}).strict();

export type CreditorAddress = z.infer<typeof creditorAddressSchema>;

export interface RecipientAddress {
  normalizedName?: string | null;
  street: string;
  city: string;
  state: string;
  zip: string;
}

export function isCompleteRecipientAddress(value: unknown): value is RecipientAddress {
  if (!value || typeof value !== 'object') return false;
  const address = value as Record<string, unknown>;
  return [address.street, address.city, address.state, address.zip]
    .every(item => typeof item === 'string' && item.trim().length > 0)
    && stateCodeSchema.safeParse(address.state).success
    && zipCodeSchema.safeParse(address.zip).success;
}

export function formatRecipientAddress(name: string, address: RecipientAddress): string {
  return `${name}\n${address.street}\n${address.city}, ${address.state} ${address.zip}`;
}

export function isNonBureauMethodology(value: unknown): value is NonBureauMethodology {
  return typeof value === 'string' && (NON_BUREAU_METHODOLOGIES as readonly string[]).includes(value);
}

export function nonBureauStrategy(methodology: string | undefined): string | null {
  if (!isNonBureauMethodology(methodology)) return null;
  switch (methodology) {
    case 'debt_validation':
      return 'This is a debt-validation request under FDCPA 15 U.S.C. § 1692g. Request validation of the debt, the amount claimed, the name of the current creditor, and the authority to collect. Keep this request focused on collection validation. Do not say or suggest when a collection notice was sent or received, or that this request is inside or outside any time period.';
    case 'goodwill':
      return 'This is a goodwill request based on the account history and the consumer’s circumstances. Ask the creditor to consider a voluntary courtesy adjustment and keep the request focused on a voluntary accommodation.';
    case 'pay_for_delete':
      return 'This is a pay-for-delete proposal. State the proposed payment conditionally and ask whether the collector will agree in writing to request deletion of its collection reporting after cleared payment. Do not promise payment.';
    case 'cease_desist':
      return 'This is a cease-and-desist notice to a debt collector. Direct the collector to stop further communications except where legally permitted, and identify the account clearly. Keep the notice focused on communications.';
    case 'direct_dispute':
      return 'This is a courtesy direct dispute sent to the creditor or furnisher. Identify the specific account detail that is inaccurate or incomplete and request voluntary review and correction. Keep the request focused on the specific account detail.';
  }
}

export const BUREAU_STRATEGY_ERROR = 'This strategy is for a letter to a creditor or collector and cannot be sent to a credit bureau. Choose a bureau strategy, or address the letter to the company.';

/**
 * True when a request names a bureau as the recipient of a creditor or collector strategy (the routes answer 400).
 * The strategy is a methodology, or a dispute type that means one.
 */
export function isBureauAddressedCompanyStrategy(
  strategies: { methodology?: unknown; disputeType?: unknown },
  ...recipientHints: unknown[]
): boolean {
  const explicit = recipientHints.find(value => typeof value === 'string' && value.length > 0);
  return explicit === 'bureau'
    && (isNonBureauMethodology(strategies.methodology) || isNonBureauMethodology(strategies.disputeType) || strategies.disputeType === 'direct_creditor');
}

/** True when the request sent a dunning notice date that is not a valid date, or is in the future (the route answers 400). */
export function isInvalidDunningNoticeDate(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return true;
  // The round trip refuses a day that does not exist, such as February 30.
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== value) return true;
  return value > businessDate();
}

/**
 * What to store for the dunning notice date: `undefined` when the request did not include the field (the stored
 * value is kept, as on a regeneration), `null` only when the request says null (clears it), else the date.
 * Call `isInvalidDunningNoticeDate` first; an invalid value is treated as not sent.
 */
export function parseDunningNoticeDate(value: unknown): Date | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string' || isInvalidDunningNoticeDate(value)) return undefined;
  return new Date(value);
}

export function dunningWindowNotice(dunningNoticeDate?: string | Date | null, now = new Date()): string | null {
  if (!dunningNoticeDate) return null;
  const date = new Date(dunningNoticeDate);
  if (Number.isNaN(date.valueOf())) return null;
  // Both ends are calendar days: the notice date as recorded, and today in New York.
  const days = (Date.parse(businessDate(now)) - Date.parse(date.toISOString().slice(0, 10))) / (24 * 60 * 60 * 1000);
  return days > 30 ? 'More than 30 days have passed since the recorded collection notice date.' : null;
}
