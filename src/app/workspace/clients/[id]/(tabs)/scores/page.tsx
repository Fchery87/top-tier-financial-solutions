import { redirect } from 'next/navigation';
import {
  loadCanWriteClient, loadClientAccess, loadClientCore, loadClientCreditData, loadClientScoreMarkers,
} from '@/lib/client-workspace/loaders';
import { loadForTab } from '@/lib/client-workspace/tab-access';
import { toCreditReports, toDisputes, toScoreHistory } from '@/lib/client-workspace/view-models';
import { ScoresTab } from '@/components/workspace/client-detail/ScoresTab';
import { ProgressTab } from '@/components/workspace/ProgressTab';

export default async function ScoresPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // Layouts do not re-run on client navigation, so this page authorizes itself (clients:read) before loading anything.
  const data = await loadForTab(async () => {
    if (!(await loadClientAccess(id))) return null;
    const [core, credit, markers, canWrite] = await Promise.all([
      loadClientCore(id), loadClientCreditData(id), loadClientScoreMarkers(id), loadCanWriteClient(),
    ]);
    return core ? { core, credit, markers, canWrite } : null;
  });
  if (!data) redirect('/workspace/clients');

  const scoreHistory = toScoreHistory(data.core.score_history);
  return (
    <div className="space-y-6">
      <ScoresTab clientId={id} canWrite={data.canWrite} history={scoreHistory} markers={data.markers} />
      <ProgressTab
        clientId={id}
        creditReports={toCreditReports(data.core.credit_reports)}
        scoreHistory={scoreHistory}
        disputes={toDisputes(data.credit.disputes)}
      />
    </div>
  );
}
