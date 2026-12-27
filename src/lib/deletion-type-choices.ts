import { negativeItemTypeEnum, type NegativeItemType } from '@/db/schema';
import { deletionPriceFor, type FeePrices } from '@/lib/fee-terms';

export interface TypeChoice {
  itemType: NegativeItemType;
  amountCents: number;
}

const VALID_ITEM_TYPES = new Set<string>(negativeItemTypeEnum.enumValues);

/**
 * Priced type choices for a candidate with more than one distinct negative item type at this bureau.
 * Returns null when there are fewer than two distinct types, or 'invalid_price' when any locked price is not a positive integer.
 */
export function buildTypeChoices(
  itemTypes: readonly NegativeItemType[] | undefined,
  prices: FeePrices,
): TypeChoice[] | null | 'invalid_price' {
  if (!itemTypes) return null;
  const distinct = [...new Set(itemTypes)];
  if (distinct.length < 2) return null;
  const choices: TypeChoice[] = [];
  for (const itemType of distinct) {
    const amountCents = deletionPriceFor(prices, itemType);
    if (!Number.isInteger(amountCents) || amountCents <= 0) return 'invalid_price';
    choices.push({ itemType, amountCents });
  }
  return choices;
}

export class MalformedTypeChoicesError extends Error {}

/**
 * Parses `signals.typeChoices`.
 * Returns null when the key is absent, or the validated list (at least 2 distinct enum types with positive integer cents).
 * Throws MalformedTypeChoicesError when the key is present but malformed so callers fail closed.
 */
export function typeChoicesOf(signals: Record<string, unknown> | null): TypeChoice[] | null {
  if (!signals || !('typeChoices' in signals) || signals.typeChoices === undefined) return null;
  const raw = signals.typeChoices;
  if (!Array.isArray(raw) || raw.length < 2) {
    throw new MalformedTypeChoicesError('typeChoices must contain at least two choices');
  }
  const seen = new Set<string>();
  const choices: TypeChoice[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new MalformedTypeChoicesError('typeChoices entry must be an object');
    }
    const { itemType, amountCents } = entry as Record<string, unknown>;
    if (typeof itemType !== 'string' || !VALID_ITEM_TYPES.has(itemType)) {
      throw new MalformedTypeChoicesError('Unknown itemType in typeChoices');
    }
    if (seen.has(itemType)) {
      throw new MalformedTypeChoicesError('Duplicate itemType in typeChoices');
    }
    if (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents <= 0) {
      throw new MalformedTypeChoicesError('Invalid amountCents in typeChoices');
    }
    seen.add(itemType);
    choices.push({ itemType: itemType as NegativeItemType, amountCents });
  }
  return choices;
}
