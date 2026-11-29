import { redirect } from 'next/navigation';
import { loadClientAccess } from '@/lib/client-workspace/loaders';
import { loadForTab } from '@/lib/client-workspace/tab-access';
import { BillingTab } from '@/components/workspace/client-detail/BillingTab';

export default async function BillingPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // BillingTab fetches its own data; this only authorizes (clients:read plus billing:client, as the billing API requires)
  // and confirms the client exists, without the core loader's queries or a sensitive-read record.
  const exists = await loadForTab(() => loadClientAccess(id, 'billing:client'));
  if (!exists) redirect('/workspace/clients');
  return <BillingTab clientId={id} />;
}
