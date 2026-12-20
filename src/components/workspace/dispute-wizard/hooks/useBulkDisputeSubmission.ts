import * as React from 'react';
import { toast } from 'sonner';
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
  const [bulkTrackingNumber, setBulkTrackingNumber] = React.useState('');
  const [trackingNumbersByBureau, setTrackingNumbersByBureau] = React.useState<Record<string, string>>({});
  const [bulkSubmissionMethod, setBulkSubmissionMethod] = React.useState('online');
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
        const submissionRecipient = targetRecipient === 'bureau' ? letter.bureau : targetRecipient;
        const response = await fetch(`/api/workspace/disputes/${letter.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            status: 'sent',
            trackingNumber: (trackingNumbersByBureau[bureau] ?? bulkTrackingNumber) || null,
            sentAt: sendDate.toISOString(),
            responseDeadline: responseDeadline.toISOString(),
            submissionMethod: bulkSubmissionMethod,
            submissionRecipient,
            submissionDate: sendDate.toISOString(),
          }),
        });

        if (!response.ok) {
          const body = await response.json().catch(() => ({}));
          throw new Error(typeof body.error === 'string' ? body.error : `Failed to mark ${letter.id} as sent`);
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
    bulkTrackingNumber,
    bulkSubmissionMethod,
    getGeneratedLetters,
    getSelectedClient,
    getTargetRecipient,
    trackingNumbersByBureau,
  ]);

  return {
    bulkTrackingNumber,
    setBulkTrackingNumber,
    trackingNumbersByBureau,
    setTrackingNumbersByBureau,
    bulkSubmissionMethod,
    setBulkSubmissionMethod,
    bulkSendDate,
    setBulkSendDate,
    markingAsSent,
    setMarkingAsSent,
    bulkSentSuccess,
    setBulkSentSuccess,
    handleBulkMarkAsSent,
  };
}
