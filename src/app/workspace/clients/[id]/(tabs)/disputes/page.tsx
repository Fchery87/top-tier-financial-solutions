import { loadCanWriteDisputes, loadClientCreditData, loadNextRoundSummary } from '@/lib/client-workspace/loaders';
import { loadForTab } from '@/lib/client-workspace/tab-access';
import { toDisputes, toNegativeItems } from '@/lib/client-workspace/view-models';
import { DisputesTab } from '@/components/workspace/client-detail/DisputesTab';
import { NextRoundTray } from '@/components/workspace/client-detail/NextRoundTray';
import { SecondaryBureausCard } from '@/components/workspace/client-detail/SecondaryBureausCard';
import { getAllSecondaryBureaus } from '@/lib/secondary-bureaus';

export default async function DisputesPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // No report on this tab, so the tray shows the client's primary draft round.
  const [credit, nextRound, canWriteDisputes] = await loadForTab(() => Promise.all([
    loadClientCreditData(id), loadNextRoundSummary(id, null), loadCanWriteDisputes(),
  ]));
  return (
    <>
      <DisputesTab clientId={id} negativeItems={toNegativeItems(credit.negative_items)} disputes={toDisputes(credit.disputes)} />
      <SecondaryBureausCard clientId={id} bureaus={getAllSecondaryBureaus()} canWrite={canWriteDisputes} />
      <NextRoundTray clientId={id} round={nextRound} />
    </>
  );
}
