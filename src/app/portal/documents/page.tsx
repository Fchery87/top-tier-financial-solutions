import { redirect } from 'next/navigation';
import { getPortalSessionUser } from '@/lib/portal-session';
import { findPortalClientId } from '@/lib/portal/client';
import { loadPortalDocuments } from '@/lib/portal/overview';
import { logServerEvent } from '@/lib/server-logger';
import PortalDocumentsPanel from '@/components/portal/PortalDocumentsPanel';
import { PortalLoadError } from '@/components/portal/PortalLoadError';
import { PortalPageHeading } from '@/components/portal/PortalPageHeading';
import type { Document } from '@/components/portal/types';

export const dynamic = 'force-dynamic';

export default async function PortalDocumentsPage() {
  const user = await getPortalSessionUser();
  if (!user) redirect('/sign-in?next=/portal/documents');

  let documents: Document[];
  try {
    const clientId = await findPortalClientId(user.id);
    documents = clientId ? await loadPortalDocuments(clientId) : [];
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.portal.documents.load_failed', error });
    return <PortalLoadError />;
  }

  return (
    <div className="container mx-auto max-w-3xl space-y-6 px-4 py-8 md:px-6">
      <PortalPageHeading
        title="Documents"
        description="Upload your ID, proof of address, Social Security card and any letters you receive. We review each one and tell you if we need a new copy."
      />
      <PortalDocumentsPanel documents={documents} />
    </div>
  );
}
