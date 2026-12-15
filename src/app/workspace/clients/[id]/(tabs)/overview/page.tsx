import { redirect } from 'next/navigation';
import { loadAssignableStaff, loadClientCore, loadClientEditableIdentity, loadClientCreditData, loadClientFeed, loadClientTasks, loadOverviewChecklists } from '@/lib/client-workspace/loaders';
import { loadForTab } from '@/lib/client-workspace/tab-access';
import { toClientDetail, toCreditAnalysis, toCreditReports, toDisputes, toScoreHistory, toTasks } from '@/lib/client-workspace/view-models';
import { FEED_OVERVIEW_LIMIT } from '@/lib/communications-feed';
import { OverviewTab } from '@/components/workspace/client-detail/OverviewTab';

export default async function OverviewPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // The page's own capability is clients:read (core and credit). Tasks are an extra: a failure or a missing
  // tasks:read shows empty lists instead of breaking the Overview.
  const [core, credit, tasks, checklists, feed, assignableStaff, editableIdentity] = await loadForTab(() =>
    Promise.all([
      loadClientCore(id),
      loadClientCreditData(id),
      loadClientTasks(id).catch(() => []),
      // The checklists are extras too: a failure hides them instead of breaking the Overview.
      loadOverviewChecklists(id).catch(() => null),
      // The latest five communications, loaded on the server; a failure hides the card.
      loadClientFeed(id, FEED_OVERVIEW_LIMIT).catch(() => null),
      // The Assigned staff choice; a failure (or no clients:write) hides it.
      loadAssignableStaff().catch(() => []),
      // Date of birth and SSN last 4 for the edit form: clients:write only; a failure hides those two fields.
      loadClientEditableIdentity(id).catch(() => null),
    ]),
  );
  if (!core) redirect('/workspace/clients');

  const creditReports = toCreditReports(core.credit_reports);
  const scoreHistory = toScoreHistory(core.score_history);
  const disputes = toDisputes(credit.disputes);

  return (
    <OverviewTab
      client={toClientDetail(core.client)}
      clientId={id}
      latestAnalysis={toCreditAnalysis(core.latest_analysis)}
      readiness={core.readiness}
      scoreHistory={scoreHistory}
      negativeItemsCount={credit.negative_items_count}
      disputes={disputes}
      creditReports={creditReports}
      clientTasks={toTasks(tasks)}
      checklists={checklists ?? undefined}
      recentCommunications={feed?.entries}
      assignableStaff={assignableStaff}
      editableIdentity={editableIdentity}
    />
  );
}
