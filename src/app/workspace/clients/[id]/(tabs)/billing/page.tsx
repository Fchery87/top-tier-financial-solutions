import { loadClientCore } from '@/lib/client-workspace/loaders';
import { loadForTab } from '@/lib/client-workspace/tab-access';
import { BillingTab } from '@/components/workspace/client-detail/BillingTab';

export default async function BillingPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // BillingTab fetches its own data; the core load only authorizes this page (cached with the layout's load).
  await loadForTab(() => loadClientCore(id));
  return <BillingTab clientId={id} />;
}
