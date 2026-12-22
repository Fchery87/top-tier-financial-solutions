import * as React from 'react';
import type { Client, GenerationMethod, InquiryItem, ItemDisputeInstruction, ItemTab, NegativeItem, PersonalInfoItem } from '../types';

interface CreditReportSummary {
  id: string;
  file_name: string;
  bureau: string | null;
  uploaded_at: string;
}

interface UseDisputeItemsOptions {
  getGenerationMethod: () => GenerationMethod;
  setSelectedClient: React.Dispatch<React.SetStateAction<Client | null>>;
  setItemDisputeInstructions: React.Dispatch<React.SetStateAction<Map<string, ItemDisputeInstruction>>>;
}

export function useDisputeItems({ getGenerationMethod, setSelectedClient, setItemDisputeInstructions }: UseDisputeItemsOptions) {
  const [negativeItems, setNegativeItems] = React.useState<NegativeItem[]>([]);
  const [selectedItems, setSelectedItems] = React.useState<string[]>([]);
  const [personalInfoItems, setPersonalInfoItems] = React.useState<PersonalInfoItem[]>([]);
  const [selectedPersonalItems, setSelectedPersonalItems] = React.useState<string[]>([]);
  const [inquiryItems, setInquiryItems] = React.useState<InquiryItem[]>([]);
  const [selectedInquiryItems, setSelectedInquiryItems] = React.useState<string[]>([]);
  const [activeTab, setActiveTab] = React.useState<ItemTab>('tradelines');
  const [loadingItems, setLoadingItems] = React.useState(false);
  const [creditReports, setCreditReports] = React.useState<CreditReportSummary[]>([]);
  const [selectedReportId, setSelectedReportId] = React.useState<string | null>(null);
  const loadedClientIdRef = React.useRef<string | null>(null);
  const loadedItemIdsRef = React.useRef<ReadonlySet<string> | null>(null);

  /** Loads the client's items; resolves true when they loaded. */
  const fetchNegativeItems = React.useCallback(async (clientId: string): Promise<boolean> => {
    setLoadingItems(true);
    try {
      const response = await fetch(`/api/workspace/clients/${clientId}`);
      if (response.ok) {
        const data = await response.json();
        setNegativeItems(data.negative_items || []);
        const loadedIds = new Set(((data.negative_items || []) as NegativeItem[]).map(item => item.id));
        loadedItemIdsRef.current = loadedIds;
        setPersonalInfoItems(data.personal_info_disputes || []);
        setInquiryItems(data.inquiry_disputes || []);
        if (loadedClientIdRef.current !== clientId) {
          setSelectedItems([]);
          setSelectedPersonalItems([]);
          setSelectedInquiryItems([]);
          loadedClientIdRef.current = clientId;
        } else {
          // An account that left the file since the last load is no longer listed, so nobody could deselect it.
          setSelectedItems(prev => (prev.every(id => loadedIds.has(id)) ? prev : prev.filter(id => loadedIds.has(id))));
        }
        const nextCreditReports: CreditReportSummary[] = data.credit_reports || [];
        setCreditReports(nextCreditReports);
        setSelectedReportId(prev => prev ?? nextCreditReports[0]?.id ?? null);
        return true;
      }
      return false;
    } catch (error) {
      console.error('Error fetching negative items:', error);
      return false;
    } finally {
      setLoadingItems(false);
    }
  }, []);

  /** The saved ids that are still on the loaded client's file; all of them when nothing has loaded to check against. */
  const keepLoadedItems = React.useCallback(
    (ids: string[]) => ids.filter(id => loadedItemIdsRef.current?.has(id) ?? true),
    [],
  );

  const handleSelectClient = React.useCallback((client: Client) => {
    loadedClientIdRef.current = null;
    loadedItemIdsRef.current = null;
    setSelectedClient(client);
    setSelectedItems([]);
    setSelectedPersonalItems([]);
    setSelectedInquiryItems([]);
    setNegativeItems([]);
    setPersonalInfoItems([]);
    setInquiryItems([]);
    setCreditReports([]);
    setSelectedReportId(null);
    setActiveTab('tradelines');
  }, [setSelectedClient]);

  const handleToggleItem = React.useCallback((itemId: string) => {
    setSelectedItems(prev => {
      if (prev.includes(itemId)) {
        setItemDisputeInstructions(prevInstructions => {
          const next = new Map(prevInstructions);
          next.delete(itemId);
          return next;
        });
        return prev.filter(id => id !== itemId);
      }

      if (getGenerationMethod() === 'template') {
        setItemDisputeInstructions(prevInstructions => {
          const next = new Map(prevInstructions);
          next.set(itemId, { itemId, instructionType: 'preset', presetCode: '' });
          return next;
        });
      }
      return [...prev, itemId];
    });
  }, [getGenerationMethod, setItemDisputeInstructions]);

  return {
    negativeItems,
    setNegativeItems,
    selectedItems,
    setSelectedItems,
    personalInfoItems,
    setPersonalInfoItems,
    selectedPersonalItems,
    setSelectedPersonalItems,
    inquiryItems,
    setInquiryItems,
    selectedInquiryItems,
    setSelectedInquiryItems,
    activeTab,
    setActiveTab,
    loadingItems,
    setLoadingItems,
    creditReports,
    setCreditReports,
    selectedReportId,
    setSelectedReportId,
    fetchNegativeItems,
    keepLoadedItems,
    handleSelectClient,
    handleToggleItem,
  };
}
