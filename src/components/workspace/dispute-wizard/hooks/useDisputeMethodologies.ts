import * as React from 'react';
import { companyRecipientFor, isCompanyRecipient, strategyFits } from '../services/strategyFit';
import type { DisputeType, Methodology, NegativeItem, ReasonCode, TargetRecipient } from '../types';

interface UseDisputeMethodologiesOptions {
  selectedItems?: string[];
  negativeItems?: NegativeItem[];
  disputeRound?: number;
  historicalRecommendations?: Record<string, string>;
  targetRecipient?: TargetRecipient;
  setTargetRecipient?: (recipient: TargetRecipient) => void;
}

export function useDisputeMethodologies({
  selectedItems = [],
  negativeItems = [],
  disputeRound = 1,
  historicalRecommendations = {},
  targetRecipient = 'bureau',
  setTargetRecipient,
}: UseDisputeMethodologiesOptions = {}) {
  const [methodologies, setMethodologies] = React.useState<Methodology[]>([]);
  const [selectedMethodology, setSelectedMethodology] = React.useState<string>('factual');
  const [recommendedMethodology, setRecommendedMethodology] = React.useState<string | null>(null);
  const [loadingMethodologies, setLoadingMethodologies] = React.useState(false);
  const [methodologiesFailed, setMethodologiesFailed] = React.useState(false);
  const [reasonCodes, setReasonCodes] = React.useState<ReasonCode[]>([]);
  const [_disputeTypes, setDisputeTypes] = React.useState<DisputeType[]>([]);

  const fetchReasonCodes = React.useCallback(async (methodology?: string) => {
    try {
      const url = methodology ? `/api/workspace/disputes/methodologies?methodology=${methodology}` : '/api/workspace/disputes/generate-letter';
      const response = await fetch(url);
      if (response.ok) {
        const data = await response.json();
        setReasonCodes(data.reason_codes || []);
        if (data.dispute_types) setDisputeTypes(data.dispute_types || []);
      }
    } catch (error) {
      console.error('Error fetching reason codes:', error);
    }
  }, []);

  const fetchMethodologies = React.useCallback(async () => {
    setLoadingMethodologies(true);
    setMethodologiesFailed(false);
    try {
      const response = await fetch('/api/workspace/disputes/methodologies');
      setMethodologiesFailed(!response.ok);
      if (response.ok) {
        const data = await response.json();
        setMethodologies(data.methodologies || []);
        if (data.reason_codes && data.reason_codes.length > 0) setReasonCodes(data.reason_codes);
      }
    } catch (error) {
      console.error('Error fetching methodologies:', error);
      setMethodologiesFailed(true);
    } finally {
      setLoadingMethodologies(false);
    }
  }, []);

  /** False only when the loaded configuration says the strategy does not fit the recipient and round. */
  const fits = React.useCallback((code: string) => {
    if (methodologies.length === 0) return true;
    const strategy = methodologies.find(entry => entry.code === code);
    return Boolean(strategy && strategyFits(strategy, targetRecipient, disputeRound));
  }, [methodologies, targetRecipient, disputeRound]);

  const getRecommendedMethodologyForItems = React.useCallback(() => {
    if (selectedItems.length === 0) return null;

    const selectedNegativeItems = negativeItems.filter(item => selectedItems.includes(item.id));
    const allCollections = selectedNegativeItems.length > 0 && selectedNegativeItems.every(item => item.item_type === 'collection');

    const recommendedFromHistory = selectedItems
      .map(itemId => historicalRecommendations[itemId])
      .find(Boolean);
    const historyApplies = !(isCompanyRecipient(targetRecipient) && recommendedFromHistory === 'debt_validation' && !allCollections);
    if (recommendedFromHistory && disputeRound === 1 && historyApplies && fits(recommendedFromHistory)) {
      return recommendedFromHistory;
    }

    if (isCompanyRecipient(targetRecipient)) return allCollections ? 'debt_validation' : 'direct_dispute';

    const hasMedical = selectedNegativeItems.some(item => {
      const type = `${item.item_type || ''} ${item.account_type || ''}`.toLowerCase();
      return type.includes('medical') || type.includes('hospital') || type.includes('healthcare');
    });
    if (!hasMedical && disputeRound >= 2) return 'method_of_verification';
    return 'factual';
  }, [selectedItems, negativeItems, disputeRound, historicalRecommendations, targetRecipient, fits]);

  React.useEffect(() => {
    setRecommendedMethodology(getRecommendedMethodologyForItems());
  }, [getRecommendedMethodologyForItems]);

  // A recommendation that arrived from elsewhere (auto-select) is shown only when it fits.
  const fittingRecommendation = recommendedMethodology && fits(recommendedMethodology)
    ? recommendedMethodology
    : getRecommendedMethodologyForItems();

  /** An AI recommendation never replaces the choice with a strategy the recipient cannot take. */
  const applyRecommendedMethodology = React.useCallback((code: string) => {
    if (fits(code) && !isCompanyRecipient(targetRecipient)) setSelectedMethodology(code);
  }, [fits, targetRecipient]);

  // The recipient and round decide the strategies, so a change, a restored draft or a prefill never keeps a
  // strategy that stopped fitting; a company strategy then decides between creditor and collector.
  React.useEffect(() => {
    if (methodologies.length === 0) return;
    if (!fits(selectedMethodology)) {
      const fallback = isCompanyRecipient(targetRecipient) ? 'direct_dispute' : 'factual';
      const recommended = getRecommendedMethodologyForItems();
      setSelectedMethodology(recommended && fits(recommended) ? recommended : fallback);
      return;
    }
    const strategy = methodologies.find(entry => entry.code === selectedMethodology);
    if (!strategy || !isCompanyRecipient(targetRecipient)) return;
    const recipient = companyRecipientFor(strategy, negativeItems.filter(item => selectedItems.includes(item.id)));
    if (recipient !== targetRecipient) setTargetRecipient?.(recipient);
  }, [methodologies, selectedMethodology, targetRecipient, fits, getRecommendedMethodologyForItems, negativeItems, selectedItems, setTargetRecipient]);

  React.useEffect(() => {
    if (selectedMethodology) void fetchReasonCodes(selectedMethodology);
  }, [selectedMethodology, fetchReasonCodes]);

  return {
    methodologies,
    setMethodologies,
    selectedMethodology,
    setSelectedMethodology,
    recommendedMethodology: fittingRecommendation,
    setRecommendedMethodology,
    applyRecommendedMethodology,
    loadingMethodologies,
    setLoadingMethodologies,
    methodologiesFailed,
    reasonCodes,
    setReasonCodes,
    fetchReasonCodes,
    fetchMethodologies,
  };
}
