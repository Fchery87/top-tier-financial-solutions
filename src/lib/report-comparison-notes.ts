import { bureauName } from '@/lib/item-timeline';
import type { SpecificBureau } from '@/lib/tradeline-matching';

/** What a comparison left out, in words for staff. Empty when both reports could be compared in full. */
export function comparisonGaps(gaps: { coverageUnknown: readonly SpecificBureau[]; unplacedItems: number; ambiguousItems: number; ambiguousAccounts: number }): string[] {
  const notes: string[] = [];
  if (gaps.coverageUnknown.length > 0) {
    notes.push(`Not compared: ${gaps.coverageUnknown.map(bureauName).join(', ')}. The two reports cannot be compared there, so the counts leave out what they show. Check both reports by hand.`);
  }
  if (gaps.unplacedItems > 0) {
    notes.push(`${gaps.unplacedItems} negative ${gaps.unplacedItems === 1 ? 'item names' : 'items name'} no bureau, so ${gaps.unplacedItems === 1 ? 'it was' : 'they were'} not compared.`);
  }
  const alike = (count: number, noun: string) => {
    if (count > 0) notes.push(`${count} ${noun} could not be told apart, because one report lists several that read the same or an account number could not be read. They were not compared.`);
  };
  alike(gaps.ambiguousItems, 'negative items');
  alike(gaps.ambiguousAccounts, 'accounts');
  return notes;
}
