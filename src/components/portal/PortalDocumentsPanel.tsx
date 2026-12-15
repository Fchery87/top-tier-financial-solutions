'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import PortalDocuments from '@/components/portal/PortalDocuments';
import PortalUploadModal from '@/components/portal/PortalUploadModal';
import type { Document } from '@/components/portal/types';

/** The Documents tab: every document with its review status, and the upload modal. Refreshes from the server. */
export default function PortalDocumentsPanel({ documents }: { documents: Document[] }) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <PortalDocuments documents={documents} onUpload={() => setOpen(true)} />
      <PortalUploadModal open={open} onClose={() => setOpen(false)} onUploadComplete={() => router.refresh()} />
    </>
  );
}
