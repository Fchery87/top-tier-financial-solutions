import { redirect } from 'next/navigation';
import { requireCapability } from '@/lib/admin-session';
import { loadCanWriteClient, loadClientAccess } from '@/lib/client-workspace/loaders';
import { loadForTab } from '@/lib/client-workspace/tab-access';
import { AgreementsTab } from '@/components/workspace/client-detail/AgreementsTab';

export default async function AgreementsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // AgreementsTab fetches its own data (no contact fields); this authorizes agreements:read and checks the client exists.
  const exists = await loadForTab(() => loadClientAccess(id, 'agreements:read'));
  if (!exists) redirect('/workspace/clients');
  const [sender, canInvite] = await Promise.all([requireCapability('agreements:write'), loadCanWriteClient()]);
  return <AgreementsTab clientId={id} canSend={Boolean(sender)} canInvite={canInvite} />;
}
