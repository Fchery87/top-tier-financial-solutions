import * as React from 'react';
import type { StaffFactDraft, StaffFactQuestions } from '../types/letter-generation';
import type { GenerationMethod, RecipientAddress, TargetRecipient } from '../types';

export function useDisputeWizardOptions() {
  const [disputeRound, setDisputeRound] = React.useState(1);
  const [targetRecipient, setTargetRecipient] = React.useState<TargetRecipient>('bureau');
  const [priorDisputeId, setPriorDisputeId] = React.useState('');
  const [selectedBureaus, setSelectedBureaus] = React.useState<string[]>(['transunion', 'experian', 'equifax']);
  const [generationMethod, setGenerationMethod] = React.useState<GenerationMethod>('template');
  const [combineItemsPerBureau, setCombineItemsPerBureau] = React.useState(true);
  const [requestManualReview, setRequestManualReview] = React.useState(false);
  const [selectedReasonCodes, setSelectedReasonCodes] = React.useState<string[]>([]);
  const [selectedDisputeType, _setSelectedDisputeType] = React.useState('standard');
  const [customReason, _setCustomReason] = React.useState('');
  const [recipientAddress, setRecipientAddress] = React.useState<RecipientAddress | null>(null);
  const [dunningNoticeDate, setDunningNoticeDate] = React.useState('');
  const [staffFacts, setStaffFacts] = React.useState<Record<string, StaffFactDraft>>({});
  const [historyQuestions, setHistoryQuestions] = React.useState<Record<string, StaffFactQuestions>>({});

  const handleToggleBureau = React.useCallback((bureau: string) => {
    setSelectedBureaus(prev => prev.includes(bureau) ? prev.filter(b => b !== bureau) : [...prev, bureau]);
  }, []);

  return {
    disputeRound,
    setDisputeRound,
    targetRecipient,
    setTargetRecipient,
    priorDisputeId,
    setPriorDisputeId,
    selectedBureaus,
    setSelectedBureaus,
    generationMethod,
    setGenerationMethod,
    combineItemsPerBureau,
    setCombineItemsPerBureau,
    requestManualReview,
    setRequestManualReview,
    selectedReasonCodes,
    setSelectedReasonCodes,
    selectedDisputeType,
    customReason,
    recipientAddress,
    dunningNoticeDate,
    setDunningNoticeDate,
    setRecipientAddress,
    staffFacts,
    setStaffFacts,
    historyQuestions,
    setHistoryQuestions,
    handleToggleBureau,
  };
}
