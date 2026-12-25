'use client';

import * as React from 'react';
import { FileText } from 'lucide-react';
import { toast } from 'sonner';
import PortalLetterConsent from '@/components/portal/PortalLetterConsent';
import PortalLetterPreview from '@/components/portal/PortalLetterPreview';
import type { LetterForApproval } from '@/components/portal/types';

/**
 * The latest round's dispute letters. Approval is optional and only offered before a letter is sent; nothing waits
 * for it. It fetches on its own because GET /api/portal/letters opens the approval records it lists (a write), which
 * a server render must not do.
 */
export default function PortalLetterApprovals() {
  const [letters, setLetters] = React.useState<LetterForApproval[]>([]);
  const [signature, setSignature] = React.useState('');
  const [approving, setApproving] = React.useState(false);
  const [selected, setSelected] = React.useState<LetterForApproval | null>(null);

  const isUnreadable = (letter: LetterForApproval) => Boolean(letter.letter_unreadable) || letter.letter_content === null;
  const unsent = React.useMemo(() => letters.filter((letter) => !letter.sent && !isUnreadable(letter)), [letters]);
  const pending = React.useMemo(() => unsent.filter((letter) => letter.status === 'pending'), [unsent]);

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
        const response = await fetch('/api/portal/letters/approve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ approval_id: letter.approval_id, dispute_id: letter.dispute_id, signature_text: signature.trim() }),
        });
        // Sent since the page loaded: say so and show the letters as they are now.
        if (response.status === 409) {
          toast.error((await response.json()).error);
          continue;
        }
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
      {unsent.length > 0 && (
        <button
          type="button"
          onClick={() => setSelected(unsent[0] || null)}
          className="flex w-full items-start gap-3 border border-border bg-card p-4 text-left transition-colors hover:bg-muted/60"
        >
          <FileText className="mt-0.5 h-5 w-5 shrink-0 text-secondary" aria-hidden="true" />
          <span>
            <span className="block text-sm font-semibold text-foreground">{unsent.length} letter{unsent.length === 1 ? '' : 's'} not sent yet</span>
            <span className="mt-1 block text-sm text-muted-foreground">You can read {unsent.length === 1 ? 'it' : 'them'} now. You do not need to do anything.</span>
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
