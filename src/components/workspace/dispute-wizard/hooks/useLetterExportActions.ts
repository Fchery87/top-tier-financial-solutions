import * as React from 'react';
import { toast } from 'sonner';
import { checkLetterHistory } from '@/components/workspace/disputes/letter-history-check';

/** A copied or downloaded letter leaves the app without the send checks, so its history is checked here. */
async function mayExport(disputeId: string): Promise<boolean> {
  const history = await checkLetterHistory(disputeId);
  if (!history.ok) toast.error('This letter could not be checked. Try again.');
  else if (history.issue) toast.error(history.issue);
  return history.ok && history.issue === null;
}

export function useLetterExportActions() {
  const copyToClipboard = React.useCallback(async (content: string, disputeId: string) => {
    if (!await mayExport(disputeId)) return;
    try {
      await navigator.clipboard.writeText(content);
    } catch {
      toast.error('The letter could not be copied. Try again.');
    }
  }, []);

  const downloadLetter = React.useCallback(async (content: string, filename: string, disputeId: string) => {
    if (!await mayExport(disputeId)) return;
    const blob = new Blob([content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, []);

  return {
    copyToClipboard,
    downloadLetter,
  };
}
