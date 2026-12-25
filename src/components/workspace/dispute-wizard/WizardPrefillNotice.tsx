'use client';

import * as React from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { useWizardContext } from './WizardContext';

/** Why a round list was not used, or which of its items and bureaus were left out. Dismissible. */
export function WizardPrefillNotice() {
  const { prefillNotices, dismissPrefillNotices } = useWizardContext();
  if (prefillNotices.length === 0) return null;

  return (
    <div role="status" data-testid="wizard-prefill-notice" className="flex items-start gap-3 rounded-lg border border-warning/40 bg-warning/10 px-4 py-3 text-sm text-foreground">
      <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" aria-hidden="true" />
      <ul className="min-w-0 flex-1 space-y-1 break-words">
        {prefillNotices.map((notice) => <li key={notice}>{notice}</li>)}
      </ul>
      <Button type="button" variant="ghost" size="sm" onClick={dismissPrefillNotices} aria-label="Dismiss notice" className="-my-1 h-8 w-8 flex-shrink-0 p-0">
        <X className="h-4 w-4" />
      </Button>
    </div>
  );
}
