import { bureauName } from '@/lib/item-timeline';
import type { SpecificBureau } from '@/lib/tradeline-matching';

/** What a comparison left out, in words for staff. Empty when both reports could be compared in full. */
export function comparisonGaps(gaps: { coverageUnknown: readonly SpecificBureau[]; unplacedItems: number }): string[] {
  const notes: string[] = [];
  if (gaps.coverageUnknown.length > 0) {
    notes.push(`Not compared: ${gaps.coverageUnknown.map(bureauName).join(', ')}. Only one of the two reports shows anything there, so the counts leave it out. Check both reports by hand.`);
  }
  if (gaps.unplacedItems > 0) {
    notes.push(`${gaps.unplacedItems} negative ${gaps.unplacedItems === 1 ? 'item names' : 'items name'} no bureau, so ${gaps.unplacedItems === 1 ? 'it was' : 'they were'} not compared.`);
  }
  return notes;
}
