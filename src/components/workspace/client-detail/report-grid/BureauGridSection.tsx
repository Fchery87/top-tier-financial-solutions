'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Select } from '@/components/ui/Select';
import type { BureauGridAccount, GridSummary } from '@/lib/report-view/bureau-grid-model';
import type { GridComparison } from '@/lib/report-comparison';
import type { CreditReport } from '../types';
import { formatDate } from '../types';
import { BureauGrid } from './BureauGrid';
import type { GridActionHandler, GridActionKind } from './types';

export interface ReportGrid {
  reportId: string;
  accounts: BureauGridAccount[];
  summary: GridSummary;
}

interface BureauGridSectionProps {
  clientId: string;
  creditReports: CreditReport[];
  grid: ReportGrid | null;
  comparison: GridComparison | null;
  compare: boolean;
  onAction?: GridActionHandler;
  actions?: readonly GridActionKind[];
}

const reportLabel = (report: CreditReport) =>
  `${report.file_name} · ${formatDate(report.uploaded_at)}${report.parser_review_status ? ` · ${report.parser_review_status.replace(/_/g, ' ')}` : ''}`;

/** Report picker, "Compare with previous" and the bureau grid. Both controls are URL state (?report=, ?compare=1). */
export function BureauGridSection({ clientId, creditReports, grid, comparison, compare, onAction, actions }: BureauGridSectionProps) {
  const router = useRouter();
  const pickerId = React.useId();
  const completed = creditReports.filter((report) => report.parse_status === 'completed');
  const navigate = (reportId: string, withCompare: boolean) => {
    const query = new URLSearchParams({ report: reportId });
    if (withCompare) query.set('compare', '1');
    router.push(`/workspace/clients/${clientId}/reports?${query.toString()}`);
  };

  return (
    <Card className="bg-card border border-border">
      <CardHeader className="space-y-3">
        <div>
          <CardTitle className="text-sm font-semibold">Accounts by bureau</CardTitle>
          <CardDescription>TransUnion, Experian and Equifax side by side, with staff corrections applied.</CardDescription>
        </div>
        {grid && completed.length > 0 && (
          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="min-w-0 flex-1">
              <label htmlFor={pickerId} className="mb-1 block text-xs font-medium text-muted-foreground">Report</label>
              <Select
                id={pickerId}
                value={grid.reportId}
                onChange={(event) => navigate(event.target.value, compare)}
                options={completed.map((report) => ({ value: report.id, label: reportLabel(report) }))}
                className="h-11"
              />
            </div>
            <Button variant="outline" className="min-h-11" aria-pressed={compare} onClick={() => navigate(grid.reportId, !compare)}>
              {compare ? 'Hide comparison' : 'Compare with previous'}
            </Button>
          </div>
        )}
      </CardHeader>
      <CardContent>
        {grid ? (
          <BureauGrid
            key={grid.reportId}
            clientId={clientId}
            reportId={grid.reportId}
            accounts={grid.accounts}
            summary={grid.summary}
            comparison={compare ? comparison : null}
            onAction={onAction}
            actions={actions}
          />
        ) : (
          <p className="py-6 text-center text-sm text-muted-foreground">
            {completed.length === 0 ? 'Analyze a report to see its accounts by bureau.' : 'This report could not be loaded.'}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
