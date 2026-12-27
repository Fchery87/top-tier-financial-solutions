import { AccountNumberUnreadableError } from '@/lib/disputes/account-number-refusal';
import { loadEffectiveNegativeItemsWithAccounts } from '@/lib/report-view/effective-items';

/**
 * The account number a letter states for each negative item: the linked credit account's Effective Value
 * (`credit_accounts.account_number` with live `item_corrections` applied). An item with no linked account has no
 * account number (null); it is never derived from the item's id. A stored number that cannot be read is not a missing
 * one: it throws AccountNumberUnreadableError, so no letter goes out without the number it should state.
 */
export async function loadEffectiveAccountNumbers(negativeItemIds: string[]): Promise<Map<string, string | null>> {
  const ids = [...new Set(negativeItemIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (ids.length === 0) return new Map();
  const items = await loadEffectiveNegativeItemsWithAccounts({ ids }, { includeNotDisputing: true });
  if (items.some((item) => item.account?.accountNumberUnreadable)) throw new AccountNumberUnreadableError();
  return new Map(items.map((item) => [item.id, item.account?.accountNumber || null]));
}

export async function loadEffectiveAccountNumber(negativeItemId: string | null | undefined): Promise<string | null> {
  if (!negativeItemId) return null;
  return (await loadEffectiveAccountNumbers([negativeItemId])).get(negativeItemId) ?? null;
}
