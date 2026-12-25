'use client';

import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { FileSignature, Loader2 } from 'lucide-react';
import type { LetterForApproval } from '@/components/portal/types';

interface PortalLetterConsentProps {
  letters: LetterForApproval[];
  pendingLetters: LetterForApproval[];
  signature: string;
  approvingLetters: boolean;
  onSignatureChange: (value: string) => void;
  onApprove: () => void;
  onLetterClick: (letter: LetterForApproval) => void;
}

export default function PortalLetterConsent({
  letters, pendingLetters, signature, approvingLetters,
  onSignatureChange, onApprove, onLetterClick,
}: PortalLetterConsentProps) {
  if (letters.length === 0) return null;

  return (
    <Card className="bg-card/80 backdrop-blur-sm border-border/50">
      <CardHeader>
        <CardTitle className="font-display text-xl flex items-center gap-2">
          <FileSignature className="w-5 h-5 text-secondary" />
          Dispute Letters
        </CardTitle>
        <CardDescription>
          Letters for your latest dispute round. Open one to read the full text.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2 max-h-[180px] overflow-y-auto">
          {letters.map((letter, index) => {
            const unreadable = Boolean(letter.letter_unreadable) || letter.letter_content === null;
            return (
              <button
                key={`${letter.dispute_id}-${letter.bureau || 'all'}-${letter.round ?? 1}-${index}`}
                type="button"
                onClick={() => onLetterClick(letter)}
                className="w-full text-left p-3 rounded-lg border border-border/60 bg-muted/40 hover:bg-muted/60 transition-colors"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-foreground truncate">{letter.creditor_name}</p>
                    <p className="text-xs text-muted-foreground">
                      Round {letter.round ?? 1} &bull; {(letter.bureau || 'all bureaus').toUpperCase()}
                    </p>
                    {unreadable && (
                      <p className="mt-1 text-xs text-muted-foreground">
                        This letter can&apos;t be shown right now. We&apos;ve been notified.
                      </p>
                    )}
                  </div>
                  <span className={`text-[11px] px-2 py-1 rounded-full border ${
                    !unreadable && (letter.sent || letter.status === 'approved')
                      ? 'bg-success/10 border-success/30 text-success'
                      : 'border-border text-muted-foreground'
                  }`}>
                    {unreadable ? 'Unavailable' : letter.sent ? 'Sent' : letter.status === 'approved' ? 'Approved' : 'Not sent yet'}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
        {pendingLetters.length > 0 && (
          <div className="space-y-2 pt-3 border-t border-border/60">
            <label className="text-xs font-medium text-muted-foreground" htmlFor="letter-signature">
              Approving is optional. To record your approval, type your full name
            </label>
            <Input
              id="letter-signature"
              value={signature}
              onChange={(e) => onSignatureChange(e.target.value)}
              placeholder="Full legal name"
              className="h-9 text-sm"
            />
            <Button
              type="button"
              className="w-full mt-1"
              onClick={onApprove}
              disabled={approvingLetters || pendingLetters.length === 0}
            >
              {approvingLetters ? (
                <><Loader2 className="w-4 h-4 mr-2 animate-spin" />Recording Approval...</>
              ) : 'Approve letters not sent yet'}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
