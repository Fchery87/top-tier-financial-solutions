import * as React from 'react';
import { Search } from 'lucide-react';
import { Input } from '@/components/ui/Input';
import type { GridFilters as GridFilterState } from '@/lib/report-view/bureau-grid-model';
import { cn } from '@/lib/utils';

type FlagName = Exclude<keyof GridFilterState, 'search'>;

const FLAGS: Array<{ name: FlagName; label: string }> = [
  { name: 'negatives', label: 'Negatives' },
  { name: 'differences', label: 'Bureau differences' },
  { name: 'disputed', label: 'Disputed' },
  { name: 'notDisputing', label: 'Not disputing' },
  { name: 'inNextRound', label: 'In next round' },
];

export const NO_FILTERS: GridFilterState = { negatives: false, differences: false, disputed: false, notDisputing: false, inNextRound: false, search: '' };

interface GridFiltersProps {
  filters: GridFilterState;
  onChange: (filters: GridFilterState) => void;
}

/** Filter toggles (all active ones must hold) and the creditor / last-four search. */
export function GridFilters({ filters, onChange }: GridFiltersProps) {
  const searchId = React.useId();
  return (
    <div className="space-y-3">
      <div className="relative">
        <label htmlFor={searchId} className="sr-only">Search creditor or account last four</label>
        <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          id={searchId}
          type="search"
          value={filters.search}
          onChange={(event) => onChange({ ...filters, search: event.target.value })}
          placeholder="Search creditor or last four"
          className="h-11 pl-9"
        />
      </div>
      <div role="group" aria-label="Filter accounts" className="flex flex-wrap gap-2">
        {FLAGS.map((flag) => (
          <button
            key={flag.name}
            type="button"
            aria-pressed={filters[flag.name]}
            onClick={() => onChange({ ...filters, [flag.name]: !filters[flag.name] })}
            className={cn(
              'min-h-11 rounded-full border px-3 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              filters[flag.name] ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-card hover:bg-muted',
            )}
          >
            {flag.label}
          </button>
        ))}
      </div>
    </div>
  );
}
