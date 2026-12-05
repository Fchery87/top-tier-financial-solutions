import * as React from 'react';
import type { BureauCell } from '@/lib/report-view/bureau-grid-model';
import { formatCurrency, formatDate } from '@/lib/format';
import { cn } from '@/lib/utils';

export const NOT_REPORTED = 'Not reported';

/** The values a cell shows, with the grid mismatch field each one is compared on. */
const FIELDS: Array<{ label: string; mismatch: string | null; read: (cell: BureauCell) => string | null }> = [
  { label: 'Status', mismatch: 'status', read: (cell) => cell.status },
  { label: 'Balance', mismatch: 'balance', read: (cell) => (cell.balanceCents === null ? null : formatCurrency(cell.balanceCents)) },
  { label: 'Opened', mismatch: 'dateOpened', read: (cell) => (cell.dateOpened ? formatDate(`${cell.dateOpened}T00:00:00`) : null) },
  { label: 'Account', mismatch: null, read: (cell) => cell.accountNumberMasked },
];

export const fieldLabel = (field: string) => field.replace(/_/g, ' ');

export function TextBadge({ children, tone, title }: { children: React.ReactNode; tone: 'differs' | 'corrected' | 'neutral'; title?: string }) {
  return (
    <span
      title={title}
      className={cn(
        'inline-flex items-center rounded border px-1 text-[11px] font-medium leading-4',
        tone === 'differs' && 'border-warning/40 bg-warning/10 text-warning',
        tone === 'corrected' && 'border-secondary/40 bg-secondary/10 text-secondary',
        tone === 'neutral' && 'border-border bg-muted text-muted-foreground',
      )}
    >
      {children}
    </span>
  );
}

interface BureauCellViewProps {
  bureauLabel: string;
  cell: BureauCell | undefined | null;
  mismatchFields: string[];
}

/** One bureau's values for an account. Differences and corrections are labelled in text, not colour alone. */
export function BureauCellView({ bureauLabel, cell, mismatchFields }: BureauCellViewProps) {
  if (!cell) {
    return (
      <div className="min-w-0 rounded-md border border-dashed border-border p-2 text-xs text-muted-foreground">
        <p className="font-medium text-foreground md:sr-only">{bureauLabel}</p>
        <p>{NOT_REPORTED}</p>
      </div>
    );
  }
  const differs = FIELDS.some((field) => field.mismatch && mismatchFields.includes(field.mismatch));
  return (
    <div className={cn('min-w-0 rounded-md border p-2 text-xs', differs ? 'border-warning/60' : 'border-border')}>
      <p className="font-medium md:sr-only">{bureauLabel}</p>
      {cell.corrected.length > 0 && (
        <p className="mb-1">
          <TextBadge tone="corrected" title={`Corrected: ${cell.corrected.map(fieldLabel).join(', ')}`}>corrected</TextBadge>
          <span className="sr-only"> ({cell.corrected.map(fieldLabel).join(', ')})</span>
        </p>
      )}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
        {FIELDS.map((field) => {
          const value = field.read(cell);
          const fieldDiffers = field.mismatch !== null && mismatchFields.includes(field.mismatch);
          return (
            <React.Fragment key={field.label}>
              <dt className="text-muted-foreground">{field.label}</dt>
              <dd className="flex min-w-0 flex-wrap items-center gap-1">
                <span className={cn('break-words', value === null && 'italic text-muted-foreground')}>{value ?? NOT_REPORTED}</span>
                {fieldDiffers && <TextBadge tone="differs">differs</TextBadge>}
              </dd>
            </React.Fragment>
          );
        })}
      </dl>
    </div>
  );
}
