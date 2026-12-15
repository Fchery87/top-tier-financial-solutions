'use client';

import Link from 'next/link';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Badge, type BadgeVariant } from '@/components/ui/Badge';
import { FileUp, Upload, FileText } from 'lucide-react';
import type { Document } from '@/components/portal/types';

interface PortalDocumentsProps {
  documents: Document[];
  onUpload?: () => void;
  /** Show only the newest N documents with a link to the Documents tab (Overview). */
  limit?: number;
}

const DOCUMENT_TYPE_LABELS: Record<string, string> = {
  government_id: 'Photo ID',
  ssn_card: 'Social Security card',
  proof_of_address: 'Proof of address',
  credit_report: 'Credit report',
  correspondence: 'Correspondence',
  other: 'Other',
};

const REVIEW_STATUS: Record<Document['review_status'], { label: string; variant: BadgeVariant }> = {
  pending_review: { label: 'Waiting for review', variant: 'warning' },
  accepted: { label: 'Accepted', variant: 'success' },
  rejected: { label: 'Rejected', variant: 'danger' },
};

export default function PortalDocuments({ documents, onUpload, limit }: PortalDocumentsProps) {
  const shown = limit ? documents.slice(0, limit) : documents;
  return (
    <Card className="bg-card/80 backdrop-blur-sm border-border/50">
      <CardHeader className="flex flex-row items-start justify-between gap-2">
        <div className="min-w-0">
          <CardTitle className="font-display text-xl flex items-center gap-2">
            <FileUp className="w-5 h-5 text-secondary" aria-hidden="true" />
            Documents
          </CardTitle>
          <CardDescription>Your uploads and where each one is in our review</CardDescription>
        </div>
        {onUpload && (
          <Button variant="outline" size="sm" onClick={onUpload} className="shrink-0">
            <Upload className="w-4 h-4 mr-1" aria-hidden="true" />
            Upload
          </Button>
        )}
      </CardHeader>
      <CardContent>
        {shown.length > 0 ? (
          <ul className="space-y-3">
            {shown.map((doc) => {
              const status = REVIEW_STATUS[doc.review_status] ?? REVIEW_STATUS.pending_review;
              return (
                <li key={doc.id} className="rounded-lg bg-muted/30 p-3">
                  <div className="flex items-start gap-3">
                    <FileText className="mt-0.5 h-5 w-5 shrink-0 text-secondary" aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-foreground">{doc.file_name}</p>
                      <p className="text-xs text-muted-foreground">
                        {DOCUMENT_TYPE_LABELS[doc.document_type] ?? 'Document'}
                        {' · '}
                        {new Date(doc.created_at).toLocaleDateString()}
                      </p>
                    </div>
                    <Badge variant={status.variant} className="shrink-0">{status.label}</Badge>
                  </div>
                  {doc.review_status === 'rejected' && (
                    <p className="mt-2 border-l-2 border-destructive/50 pl-3 text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">Why: </span>
                      {doc.rejection_reason || 'Our team could not use this file.'} Please upload a new copy.
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="text-center py-6">
            <FileUp className="w-10 h-10 mx-auto mb-2 text-muted-foreground/30" aria-hidden="true" />
            <p className="text-muted-foreground">No documents yet.</p>
            {onUpload && (
              <Button variant="outline" size="sm" className="mt-3" onClick={onUpload}>
                <Upload className="w-4 h-4 mr-1" aria-hidden="true" />
                Upload your first document
              </Button>
            )}
          </div>
        )}
        {limit && documents.length > limit && (
          <Link href="/portal/documents" className="mt-3 inline-block text-sm text-secondary underline-offset-4 hover:underline">
            See all {documents.length} documents
          </Link>
        )}
      </CardContent>
    </Card>
  );
}
