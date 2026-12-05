import { redirect } from 'next/navigation';
import { loadCanWriteClient, loadClientAccess, loadClientDocuments, loadClientRequests } from '@/lib/client-workspace/loaders';
import { loadForTab } from '@/lib/client-workspace/tab-access';
import { DocumentsTab } from '@/components/workspace/client-detail/DocumentsTab';

export default async function DocumentsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // Layouts do not re-run on client navigation, so this page authorizes itself (clients:read) before loading anything.
  const data = await loadForTab(async () => {
    if (!(await loadClientAccess(id))) return null;
    const [documents, requests, canWrite] = await Promise.all([loadClientDocuments(id), loadClientRequests(id), loadCanWriteClient()]);
    return { documents, requests, canWrite };
  });
  if (!data) redirect('/workspace/clients');

  // Only these fields reach the browser: no storage keys or URLs, no uploader ids.
  return (
    <DocumentsTab
      clientId={id}
      canWrite={data.canWrite}
      documents={data.documents.map((doc) => ({
        id: doc.id,
        documentType: doc.documentType,
        fileName: doc.fileName,
        uploadedByKind: doc.uploadedByKind,
        reviewStatus: doc.reviewStatus,
        rejectionReason: doc.rejectionReason,
        createdAt: doc.createdAt?.toISOString() ?? null,
      }))}
      requests={data.requests.map((request) => ({
        id: request.id,
        documentType: request.documentType,
        requestedAt: request.requestedAt.toISOString(),
        remindersSent: request.remindersSent,
      }))}
    />
  );
}
