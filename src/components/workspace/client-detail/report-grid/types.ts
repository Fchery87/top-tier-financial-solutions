import type { BureauGridAccount } from '@/lib/report-view/bureau-grid-model';
import type { SpecificBureau } from '@/lib/tradeline-matching';

export const BUREAU_COLUMNS: ReadonlyArray<{ id: SpecificBureau; label: string }> = [
  { id: 'transunion', label: 'TransUnion' },
  { id: 'experian', label: 'Experian' },
  { id: 'equifax', label: 'Equifax' },
];

/** Row actions. Tasks 7 and 9 open their dialogs from these. */
export type GridActionKind = 'dispute' | 'correct' | 'not_disputing';

/** A row action carries its account; the grid-level "Add missing item" button has none. */
export type GridAction = { kind: 'add_item' } | { kind: GridActionKind; account: BureauGridAccount };

export type GridActionHandler = (action: GridAction) => void;
