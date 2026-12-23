import * as React from 'react';
import type { GridSummary } from '@/lib/report-view/bureau-grid-model';
import type { GridComparison } from '@/lib/report-comparison';
import { BUREAU_COLUMNS } from './types';

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="min-w-0 rounded-md bg-muted/50 px-3 py-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-base font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

function ComparisonLine({ comparison }: { comparison: GridComparison }) {
  if (comparison.status === 'review_required') {
    return <p className="text-sm text-muted-foreground">Comparison needs both reports approved</p>;
  }
  if (comparison.status === 'no_previous') {
    return <p className="text-sm text-muted-foreground">No earlier completed report to compare with</p>;
  }
  const unknown = BUREAU_COLUMNS.filter((column) => comparison.coverageUnknown.includes(column.id)).map((column) => column.label);
  return (
    <>
      <p className="text-sm">
        <span className="text-muted-foreground">Compared with the previous report: </span>
        {comparison.newCount} new · {comparison.removedCount} removed · {comparison.changedCount} changed
      </p>
      {unknown.length > 0 && (
        <p className="text-sm text-warning">
          Not compared: {unknown.join(', ')}. Only one of the two reports shows anything there, so the counts leave it out. Check both reports by hand.
        </p>
      )}
    </>
  );
}

export function GridSummaryBar({ summary, comparison }: { summary: GridSummary; comparison?: GridComparison | null }) {
  return (
    <section aria-label="Report summary" className="space-y-2">
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
        {BUREAU_COLUMNS.map((column) => (
          <Stat key={column.id} label={`Negatives, ${column.label}`} value={summary.negativesByBureau[column.id]} />
        ))}
        <Stat label="Disputed" value={summary.disputed} />
        <Stat label="Deleted" value={summary.deleted} />
        <Stat label="In next round" value={summary.inNextRound} />
      </dl>
      {comparison && <ComparisonLine comparison={comparison} />}
    </section>
  );
}
