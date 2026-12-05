import { redirect } from 'next/navigation';
import { loadClientAccess, loadClientFeed, loadMessagingAccess } from '@/lib/client-workspace/loaders';
import { loadForTab } from '@/lib/client-workspace/tab-access';
import { MessagesTab } from '@/components/workspace/client-detail/MessagesTab';

export default async function MessagesPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // Layouts do not re-run on client navigation, so this page authorizes itself (clients:read) before loading anything.
  // Reading the thread needs messages:read and sending needs messages:write; the messages API enforces both again.
  const data = await loadForTab(async () => {
    if (!(await loadClientAccess(id))) return null;
    const [access, feed] = await Promise.all([loadMessagingAccess(), loadClientFeed(id)]);
    return { access, feed };
  });
  if (!data) redirect('/workspace/clients');

  return <MessagesTab clientId={id} canRead={data.access.canRead} canWrite={data.access.canWrite} initialFeed={data.feed} />;
}
