import { redirect } from 'next/navigation';
import { loadClientCore, loadClientCreditData, loadClientNotes, loadClientTasks, loadOverviewChecklists } from '@/lib/client-workspace/loaders';
import { loadForTab } from '@/lib/client-workspace/tab-access';
import { toClientDetail, toCreditAnalysis, toCreditReports, toDisputes, toNotes, toScoreHistory, toTasks } from '@/lib/client-workspace/view-models';
import { OverviewTab } from '@/components/workspace/client-detail/OverviewTab';
import { ProgressTab } from '@/components/workspace/ProgressTab';

export default async function OverviewPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // The page's own capability is clients:read (core and credit). Tasks and notes are extras: a failure or a missing
  // tasks:read shows empty lists instead of breaking the Overview.
  const [core, credit, tasks, notes, checklists] = await loadForTab(() =>
    Promise.all([
      loadClientCore(id),
      loadClientCreditData(id),
      loadClientTasks(id).catch(() => []),
      loadClientNotes(id).catch(() => []),
      // The checklists are extras too: a failure hides them instead of breaking the Overview.
      loadOverviewChecklists(id).catch(() => null),
    ]),
  );
  if (!core) redirect('/workspace/clients');

  const creditReports = toCreditReports(core.credit_reports);
  const scoreHistory = toScoreHistory(core.score_history);
  const disputes = toDisputes(credit.disputes);

  return (
    <div className="space-y-6">
      <OverviewTab
        client={toClientDetail(core.client)}
        clientId={id}
        latestAnalysis={toCreditAnalysis(core.latest_analysis)}
        readiness={core.readiness}
        scoreHistory={scoreHistory}
        negativeItemsCount={credit.negative_items_count}
        disputes={disputes}
        creditReports={creditReports}
        clientNotes={toNotes(notes)}
        clientTasks={toTasks(tasks)}
        checklists={checklists ?? undefined}
      />
      {/* Moves to the Scores tab in Task 13. */}
      <ProgressTab
        clientId={id}
        creditReports={creditReports}
        scoreHistory={scoreHistory}
        disputes={disputes}
      />
    </div>
  );
}
