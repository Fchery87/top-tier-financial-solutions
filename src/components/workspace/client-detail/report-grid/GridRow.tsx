import * as React from 'react';
import { ChevronDown } from 'lucide-react';
import type { BureauGridAccount } from '@/lib/report-view/bureau-grid-model';
import { formatItemType } from '@/lib/format';
import { cn } from '@/lib/utils';
import { BureauCellView, TextBadge } from './BureauCellView';
import { ExpandedAccount } from './ExpandedAccount';
import { BUREAU_COLUMNS, type GridActionKind } from './types';

/** Desktop column template, shared with the header row in BureauGrid. */
export const GRID_COLUMNS = 'md:grid-cols-[minmax(12rem,1.2fr)_repeat(3,minmax(0,1fr))_auto]';

interface GridRowProps {
  account: BureauGridAccount;
  expanded: boolean;
  onToggle: (key: string) => void;
  comparisonBadge: 'new' | 'changed' | null;
  onAction?: (kind: GridActionKind, account: BureauGridAccount) => void;
  actions?: readonly GridActionKind[];
}

export const GridRow = React.memo(function GridRow({ account, expanded, onToggle, comparisonBadge, onAction, actions }: GridRowProps) {
  const name = account.creditorName || 'Unnamed creditor';
  const detailsId = `grid-row-${React.useId().replace(/:/g, '')}`;
  const itemTypes = [...new Set(account.negativeItems.map((item) => item.itemType))];
  const notDisputing = account.negativeItems.some((item) => item.disposition === 'not_disputing');
  const manual = account.negativeItems.some((item) => item.source === 'manual');
  return (
    <li className="overflow-hidden rounded-lg border border-border bg-card md:rounded-none md:border-x-0 md:border-t-0">
      <div className={cn('grid grid-cols-1 gap-2 p-3 md:items-start md:gap-3', GRID_COLUMNS)}>
        <div className="min-w-0 space-y-1">
          <p className="break-words text-sm font-medium">{name}</p>
          <div className="flex flex-wrap gap-1">
            {itemTypes.map((type) => <TextBadge key={type} tone="neutral">{formatItemType(type)}</TextBadge>)}
            {comparisonBadge === 'new' && <TextBadge tone="differs">New since previous</TextBadge>}
            {comparisonBadge === 'changed' && <TextBadge tone="differs">Changed since previous</TextBadge>}
            {account.disputes.length > 0 && <TextBadge tone="neutral">Disputed</TextBadge>}
            {account.inNextRound.length > 0 && <TextBadge tone="corrected">In next round</TextBadge>}
            {notDisputing && <TextBadge tone="neutral">Not disputing</TextBadge>}
            {manual && <TextBadge tone="neutral">Manual item</TextBadge>}
          </div>
        </div>
        {BUREAU_COLUMNS.map((column) => (
          <BureauCellView key={column.id} bureauLabel={column.label} cell={account.bureaus[column.id]} mismatchFields={account.mismatchFields} />
        ))}
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={detailsId}
          aria-label={`Details for ${name}`}
          onClick={() => onToggle(account.key)}
          className="inline-flex min-h-11 w-full items-center justify-center gap-1 rounded-md border border-border px-3 text-sm font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:w-auto"
        >
          Details
          <ChevronDown aria-hidden="true" className={cn('h-4 w-4 transition-transform', expanded && 'rotate-180')} />
        </button>
      </div>
      <div id={detailsId} hidden={!expanded}>
        {expanded && <ExpandedAccount account={account} onAction={onAction} actions={actions} />}
      </div>
    </li>
  );
});
