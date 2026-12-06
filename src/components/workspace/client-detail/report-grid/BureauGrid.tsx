'use client';

import * as React from 'react';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { filterGrid, pageGrid, GRID_PAGE_SIZE, type BureauGridAccount, type GridFilters as GridFilterState, type GridSummary } from '@/lib/report-view/bureau-grid-model';
import type { GridComparison } from '@/lib/report-comparison';
import { cn } from '@/lib/utils';
import { GridFilters, NO_FILTERS } from './GridFilters';
import { GRID_COLUMNS, GridRow } from './GridRow';
import { GridSummaryBar } from './GridSummaryBar';
import { BUREAU_COLUMNS, type GridActionHandler, type GridActionKind } from './types';

export interface BureauGridProps {
  /** For the action dialogs (Tasks 7 and 9); key the grid by reportId so rows collapse on a report switch. */
  clientId: string;
  reportId: string;
  accounts: BureauGridAccount[];
  summary: GridSummary;
  /** "Compare with previous", loaded on the server when the page has ?compare=1. */
  comparison?: GridComparison | null;
  /** Opens the action dialogs (Tasks 7 and 9). Without it the grid is read-only. */
  onAction?: GridActionHandler;
  /** Row actions to offer; all of them when omitted. Task 9 adds 'dispute' where it is handled. */
  actions?: readonly GridActionKind[];
}

function comparisonBadges(comparison: GridComparison | null | undefined) {
  if (comparison?.status !== 'compared') return null;
  const newIds = new Set([...comparison.newItemIds, ...comparison.newAccountRowIds]);
  const changedIds = new Set(comparison.changedItemIds);
  return (account: BureauGridAccount): 'new' | 'changed' | null => {
    const memberIds = [
      ...account.negativeItems.map((item) => item.id),
      ...BUREAU_COLUMNS.flatMap((column) => account.bureaus[column.id]?.rowId ?? []),
      ...(account.unknownBureau ? [account.unknownBureau.rowId] : []),
    ];
    if (memberIds.some((id) => newIds.has(id))) return 'new';
    if (memberIds.some((id) => changedIds.has(id))) return 'changed';
    return null;
  };
}

/** The side-by-side bureau grid for one report: filters, search, 60 rows at a time, expandable rows. */
export function BureauGrid({ accounts, summary, comparison, onAction, actions }: BureauGridProps) {
  const [filters, setFilters] = React.useState<GridFilterState>(NO_FILTERS);
  const [pages, setPages] = React.useState(1);
  const [expanded, setExpanded] = React.useState<ReadonlySet<string>>(() => new Set());

  const filtered = React.useMemo(() => filterGrid(accounts, filters), [accounts, filters]);
  const page = pageGrid(filtered, pages);
  const badgeFor = React.useMemo(() => comparisonBadges(comparison), [comparison]);

  const changeFilters = (next: GridFilterState) => {
    setFilters(next);
    setPages(1);
  };
  const toggle = React.useCallback((key: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const rowAction = React.useMemo(
    () => (onAction ? (kind: GridActionKind, account: BureauGridAccount) => onAction({ kind, account }) : undefined),
    [onAction],
  );

  return (
    <div className="min-w-0 space-y-4">
      <GridSummaryBar summary={summary} comparison={comparison} />
      <GridFilters filters={filters} onChange={changeFilters} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground" aria-live="polite">
          Showing {page.rows.length} of {page.total} account{page.total === 1 ? '' : 's'}
        </p>
        {onAction && (
          <Button size="sm" variant="outline" className="min-h-11" onClick={() => onAction({ kind: 'add_item' })}>
            <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
            Add missing item
          </Button>
        )}
      </div>

      {page.total === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
          {accounts.length === 0 ? 'This report has no accounts.' : 'No accounts match these filters.'}
        </p>
      ) : (
        <div className="min-w-0 md:rounded-lg md:border md:border-border">
          <div aria-hidden="true" className={cn('hidden gap-3 border-b border-border bg-muted/50 px-3 py-2 text-xs font-semibold text-muted-foreground md:grid', GRID_COLUMNS)}>
            <span>Creditor</span>
            {BUREAU_COLUMNS.map((column) => <span key={column.id}>{column.label}</span>)}
            <span>Actions</span>
          </div>
          <ul aria-label="Accounts" className="space-y-3 md:space-y-0">
            {page.rows.map((account) => (
              <GridRow
                key={account.key}
                account={account}
                expanded={expanded.has(account.key)}
                onToggle={toggle}
                comparisonBadge={badgeFor ? badgeFor(account) : null}
                onAction={rowAction}
                actions={actions}
              />
            ))}
          </ul>
        </div>
      )}

      {page.remaining > 0 && (
        <div className="flex justify-center">
          <Button variant="outline" className="min-h-11" onClick={() => setPages((current) => current + 1)}>
            Show {GRID_PAGE_SIZE} more
          </Button>
        </div>
      )}
    </div>
  );
}
