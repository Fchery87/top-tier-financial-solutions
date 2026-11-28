import { z } from 'zod';
import { negativeItemTypeEnum, type NegativeItemType } from '@/db/schema';

const cents = z.number().int().positive();
const SPECIFIC_TYPES = negativeItemTypeEnum.enumValues.filter((type) => type !== 'other');

export const feePricesSchema = z.object({
  deletion: z.object({
    ...Object.fromEntries(SPECIFIC_TYPES.map((type) => [type, cents.optional()])),
    other: cents,
  }).strict(),
  credit_audit: cents.optional(),
}).strict();

export type FeePrices = {
  deletion: Partial<Record<NegativeItemType, number>> & { other: number };
  credit_audit?: number;
};

export class FeeTermsError extends Error {}

export function parseFeePrices(json: string): FeePrices {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new FeeTermsError('Fee prices are not valid JSON');
  }
  const parsed = feePricesSchema.safeParse(raw);
  if (!parsed.success) throw new FeeTermsError(`Fee prices are invalid: ${parsed.error.message}`);
  return parsed.data as FeePrices;
}

export function deletionPriceFor(prices: FeePrices, itemType: NegativeItemType): number {
  return prices.deletion[itemType] ?? prices.deletion.other;
}

export function flatDeletionPrices(amountCents: number): FeePrices {
  return { deletion: { other: amountCents } };
}

export const ITEM_TYPE_LABEL: Record<NegativeItemType, string> = {
  late_payment: 'Late payment',
  collection: 'Collection',
  charge_off: 'Charge-off',
  repossession: 'Repossession',
  foreclosure: 'Foreclosure',
  bankruptcy: 'Bankruptcy',
  judgment: 'Judgment',
  tax_lien: 'Tax lien',
  inquiry: 'Inquiry',
  other: 'Other',
};

function money(amountCents: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amountCents / 100);
}

export type PriceTableOptions = { omitFallback?: boolean };

export function renderPriceTable(prices: FeePrices, options: PriceTableOptions = {}): string[] {
  const lines = SPECIFIC_TYPES
    .filter((type) => prices.deletion[type] !== undefined)
    .map((type) => `${ITEM_TYPE_LABEL[type]} deletion, per bureau: ${money(prices.deletion[type]!)}`);
  if (!options.omitFallback) lines.push(`Any other item deletion, per bureau: ${money(prices.deletion.other)}`);
  if (prices.credit_audit !== undefined) lines.push(`Credit audit: ${money(prices.credit_audit)}`);
  return lines;
}

export function priceTableHtml(prices: FeePrices, options: PriceTableOptions = {}): string {
  const rows = renderPriceTable(prices, options).map((line) => {
    const index = line.lastIndexOf(': ');
    return `<tr><td>${line.slice(0, index)}</td><td style="text-align:right">${line.slice(index + 2)}</td></tr>`;
  });
  return `<table style="width:100%;border-collapse:collapse">${rows.join('')}</table>`;
}
