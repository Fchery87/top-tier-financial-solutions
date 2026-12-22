import * as React from 'react';
import { toast } from 'sonner';
import { sentAtFor } from '@/lib/disputes/sent-date';
import { defaultSubmissionRecipient, readSubmissionRefusal } from '@/lib/disputes/submission-form';
import type { Client, GeneratedLetter, TargetRecipient } from '../types';

interface UseBulkDisputeSubmissionOptions {
  getSelectedClient: () => Client | null;
  getGeneratedLetters: () => GeneratedLetter[];
  getTargetRecipient: () => TargetRecipient;
}

export function useBulkDisputeSubmission({
  getSelectedClient,
  getGeneratedLetters,
  getTargetRecipient,
}: UseBulkDisputeSubmissionOptions) {
  const [trackingNumbersByLetter, setTrackingNumbersByLetter] = React.useState<Record<string, string>>({});
  const [submissionMethodsByLetter, setSubmissionMethodsByLetter] = React.useState<Record<string, string>>({});
  const [bulkSendDate, setBulkSendDate] = React.useState('');
  const [markingAsSent, setMarkingAsSent] = React.useState(false);
  const [bulkSentSuccess, setBulkSentSuccess] = React.useState(false);

  // Letters this wizard already marked sent: a retry after a partial failure leaves them alone, and the screen
  // shows them as sent, since later edits to them are not saved.
  const [sentLetterIds, setSentLetterIds] = React.useState<ReadonlySet<string>>(() => new Set());

  const handleBulkMarkAsSent = React.useCallback(async () => {
    const selectedClient = getSelectedClient();
    const generatedLetters = getGeneratedLetters();
    if (!selectedClient || generatedLetters.length === 0) return;
    if (generatedLetters.some((letter) => !submissionMethodsByLetter[letter.id])) {
      toast.error('Choose a submission method for every letter.');
      return;
    }

    setMarkingAsSent(true);
    setBulkSentSuccess(false);
    try {
      const sendDate = new Date(sentAtFor(bulkSendDate));
      const responseDeadline = new Date(sendDate);
      responseDeadline.setDate(responseDeadline.getDate() + 30);

      for (const letter of generatedLetters) {
        if (sentLetterIds.has(letter.id)) continue;
        const targetRecipient = getTargetRecipient();
        const submissionRecipient = defaultSubmissionRecipient({
          targetRecipient,
          bureau: letter.bureau,
          creditorName: letter.items?.[0]?.creditorName,
        });
        const response = await fetch(`/api/workspace/disputes/${letter.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            status: 'sent',
            trackingNumber: trackingNumbersByLetter[letter.id] || null,
            sentAt: sendDate.toISOString(),
            responseDeadline: responseDeadline.toISOString(),
            submissionMethod: submissionMethodsByLetter[letter.id],
            submissionRecipient,
            submissionDate: sendDate.toISOString(),
          }),
        });

        if (!response.ok) {
          const { message, blockers } = readSubmissionRefusal(await response.json().catch(() => null), 'Failed to save some disputes. Please try again.');
          toast.error(blockers.length > 0 ? `${message}: ${blockers.join(', ')}` : message);
          return;
        }
        setSentLetterIds((sent) => new Set(sent).add(letter.id));
      }
      setBulkSentSuccess(true);
    } catch (error) {
      console.error('Error marking disputes as sent:', error);
      toast.error('Failed to save some disputes. Please try again.');
    } finally {
      setMarkingAsSent(false);
    }
  }, [
    bulkSendDate,
    submissionMethodsByLetter,
    sentLetterIds,
    getGeneratedLetters,
    getSelectedClient,
    getTargetRecipient,
    trackingNumbersByLetter,
  ]);

  return {
    sentLetterIds,
    trackingNumbersByLetter,
    setTrackingNumbersByLetter,
    submissionMethodsByLetter,
    setSubmissionMethodsByLetter,
    bulkSendDate,
    setBulkSendDate,
    markingAsSent,
    setMarkingAsSent,
    bulkSentSuccess,
    setBulkSentSuccess,
    handleBulkMarkAsSent,
  };
}
