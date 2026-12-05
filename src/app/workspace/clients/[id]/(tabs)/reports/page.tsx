import { redirect } from 'next/navigation';
import { loadClientAccess, loadClientCore } from '@/lib/client-workspace/loaders';
import { loadForTab } from '@/lib/client-workspace/tab-access';
import { toCreditReports } from '@/lib/client-workspace/view-models';
import { loadBureauGrid } from '@/lib/report-view/bureau-grid';
import { loadGridComparison } from '@/lib/report-view/report-comparison-loader';
import { ReportsTab } from '@/components/workspace/client-detail/ReportsTab';

type SearchParams = Record<string, string | string[] | undefined>;

const single = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

export default async function ReportsPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams?: Promise<SearchParams> }) {
  const { id } = await params;
  const query: SearchParams = (await searchParams) ?? {};
  const core = await loadForTab(() => loadClientCore(id));
  if (!core) redirect('/workspace/clients');
  const creditReports = toCreditReports(core.credit_reports);

  // Reports are newest first; ?report= picks one of the completed reports, else the newest.
  const completed = creditReports.filter((report) => report.parse_status === 'completed');
  const requested = single(query.report);
  const selected = completed.find((report) => report.id === requested) ?? completed[0] ?? null;
  const compare = single(query.compare) === '1';

  const [grid, comparison] = selected
    ? await loadForTab(async () => {
      // The grid shows dispute data, so it needs disputes:read, not only clients:read.
      await loadClientAccess(id, 'disputes:read');
      return Promise.all([loadBureauGrid(id, selected.id), compare ? loadGridComparison(id, selected.id) : null]);
    })
    : [null, null];

  return (
    <ReportsTab
      clientId={id}
      creditReports={creditReports}
      grid={grid && selected ? { reportId: selected.id, accounts: grid.accounts, summary: grid.summary } : null}
      comparison={comparison}
      compare={compare}
    />
  );
}
