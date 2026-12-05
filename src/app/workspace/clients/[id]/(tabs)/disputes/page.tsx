import { loadClientCreditData } from '@/lib/client-workspace/loaders';
import { loadForTab } from '@/lib/client-workspace/tab-access';
import { toDisputes, toNegativeItems } from '@/lib/client-workspace/view-models';
import { DisputesTab } from '@/components/workspace/client-detail/DisputesTab';

export default async function DisputesPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const credit = await loadForTab(() => loadClientCreditData(id));
  return <DisputesTab clientId={id} negativeItems={toNegativeItems(credit.negative_items)} disputes={toDisputes(credit.disputes)} />;
}
