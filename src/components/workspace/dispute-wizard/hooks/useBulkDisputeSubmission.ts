import * as React from 'react';
import { toast } from 'sonner';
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
  const [trackingNumbersByBureau, setTrackingNumbersByBureau] = React.useState<Record<string, string>>({});
  const [submissionMethodsByBureau, setSubmissionMethodsByBureau] = React.useState<Record<string, string>>({});
  const [bulkSendDate, setBulkSendDate] = React.useState('');
  const [markingAsSent, setMarkingAsSent] = React.useState(false);
  const [bulkSentSuccess, setBulkSentSuccess] = React.useState(false);

  const handleBulkMarkAsSent = React.useCallback(async () => {
    const selectedClient = getSelectedClient();
    const generatedLetters = getGeneratedLetters();
    if (!selectedClient || generatedLetters.length === 0) return;

    setMarkingAsSent(true);
    setBulkSentSuccess(false);
    try {
      const sendDate = bulkSendDate ? new Date(bulkSendDate) : new Date();
      const responseDeadline = new Date(sendDate);
      responseDeadline.setDate(responseDeadline.getDate() + 30);

      for (const letter of generatedLetters) {
        const bureau = letter.bureau.trim().toLowerCase();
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
            trackingNumber: trackingNumbersByBureau[bureau] || null,
            sentAt: sendDate.toISOString(),
            responseDeadline: responseDeadline.toISOString(),
            submissionMethod: submissionMethodsByBureau[bureau] ?? 'online',
            submissionRecipient,
            submissionDate: sendDate.toISOString(),
          }),
        });

        if (!response.ok) {
          const { message, blockers } = readSubmissionRefusal(await response.json().catch(() => null), 'Failed to save some disputes. Please try again.');
          toast.error(blockers.length > 0 ? `${message}: ${blockers.join(', ')}` : message);
          return;
        }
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
    submissionMethodsByBureau,
    getGeneratedLetters,
    getSelectedClient,
    getTargetRecipient,
    trackingNumbersByBureau,
  ]);

  return {
    trackingNumbersByBureau,
    setTrackingNumbersByBureau,
    submissionMethodsByBureau,
    setSubmissionMethodsByBureau,
    bulkSendDate,
    setBulkSendDate,
    markingAsSent,
    setMarkingAsSent,
    bulkSentSuccess,
    setBulkSentSuccess,
    handleBulkMarkAsSent,
  };
}
