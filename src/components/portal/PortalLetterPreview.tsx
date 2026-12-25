'use client';

import { Dialog } from '@/components/ui/Dialog';
import type { LetterForApproval } from '@/components/portal/types';

interface PortalLetterPreviewProps {
  letter: LetterForApproval | null;
  onClose: () => void;
}

export default function PortalLetterPreview({ letter, onClose }: PortalLetterPreviewProps) {
  const unreadable = Boolean(letter?.letter_unreadable) || letter?.letter_content === null;
  return (
    <Dialog
      open={letter !== null}
      onClose={onClose}
      title="Dispute Letter Preview"
      description={letter ? `Round ${letter.round ?? 1} · ${(letter.bureau || 'All bureaus').toUpperCase()} · ${letter.creditor_name}` : undefined}
      size="lg"
    >
      {unreadable ? (
        <p className="rounded-md border border-border/60 bg-muted/20 p-3 text-sm text-muted-foreground">
          This letter can&apos;t be shown right now. We&apos;ve been notified.
        </p>
      ) : (
        <pre className="whitespace-pre-wrap rounded-md border border-border/60 bg-muted/20 p-3 font-mono text-sm leading-relaxed">
          {letter?.letter_content}
        </pre>
      )}
    </Dialog>
  );
}
