'use client';

import * as React from 'react';
import { AlertTriangle } from 'lucide-react';
import { toast } from 'sonner';
import PortalLetterConsent from '@/components/portal/PortalLetterConsent';
import PortalLetterPreview from '@/components/portal/PortalLetterPreview';
import type { LetterForApproval } from '@/components/portal/types';

/**
 * Dispute letters waiting for the client's approval. It fetches on its own because GET /api/portal/letters opens
 * the approval records it lists (a write), which a server render must not do.
 */
export default function PortalLetterApprovals() {
  const [letters, setLetters] = React.useState<LetterForApproval[]>([]);
  const [signature, setSignature] = React.useState('');
  const [approving, setApproving] = React.useState(false);
  const [selected, setSelected] = React.useState<LetterForApproval | null>(null);

  const pending = React.useMemo(() => letters.filter((letter) => letter.status === 'pending'), [letters]);

  const load = React.useCallback(async () => {
    try {
      const response = await fetch('/api/portal/letters');
      if (response.ok) setLetters((await response.json()).letters || []);
    } catch {
      // The rest of the portal still works; letters show on the next load.
    }
  }, []);

  React.useEffect(() => { void load(); }, [load]);

  const approve = async () => {
    if (pending.length === 0) return;
    if (!signature.trim()) { toast.error('Please type your full name as your electronic signature.'); return; }
    setApproving(true);
    try {
      for (const letter of pending) {
        if (!letter.approval_id) continue;
        const response = await fetch('/api/portal/letters/approve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ approval_id: letter.approval_id, signature_text: signature.trim() }),
        });
        if (!response.ok) {
          toast.error('We were unable to record your approval for all letters. Please try again or contact support.');
          return;
        }
      }
      await load();
    } catch {
      toast.error('Approval failed. Please try again.');
    } finally {
      setApproving(false);
    }
  };

  return (
    <>
      {pending.length > 0 && (
        <button
          type="button"
          onClick={() => setSelected(pending[0] || null)}
          className="flex w-full items-start gap-3 border border-warning/40 bg-warning/10 p-4 text-left transition-colors hover:bg-warning/15"
        >
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-warning" aria-hidden="true" />
          <span>
            <span className="block text-sm font-semibold text-foreground">{pending.length} letter{pending.length === 1 ? '' : 's'} need your approval</span>
            <span className="mt-1 block text-sm text-muted-foreground">Review the proposed dispute letters before they are submitted.</span>
          </span>
        </button>
      )}
      <PortalLetterConsent
        letters={letters}
        pendingLetters={pending}
        signature={signature}
        approvingLetters={approving}
        onSignatureChange={setSignature}
        onApprove={approve}
        onLetterClick={setSelected}
      />
      <PortalLetterPreview letter={selected} onClose={() => setSelected(null)} />
    </>
  );
}
