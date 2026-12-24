import * as React from 'react';
import { toast } from 'sonner';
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
  const loadedNamedIdsRef = React.useRef<{ personal: ReadonlySet<string>; inquiry: ReadonlySet<string> } | null>(null);
  const selectedItemsRef = React.useRef(selectedItems);
  React.useEffect(() => { selectedItemsRef.current = selectedItems; }, [selectedItems]);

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
        const ids = (rows: Array<{ id: string }> | undefined) => new Set((rows ?? []).map(row => row.id));
        loadedNamedIdsRef.current = { personal: ids(data.personal_info_disputes), inquiry: ids(data.inquiry_disputes) };
        if (loadedClientIdRef.current !== clientId) {
          setSelectedItems([]);
          setSelectedPersonalItems([]);
          setSelectedInquiryItems([]);
          loadedClientIdRef.current = clientId;
        } else {
          // An account that left the file since the last load is no longer listed, so nobody could deselect it.
          const gone = selectedItemsRef.current.filter(id => !loadedIds.has(id)).length;
          if (gone > 0) toast.info(`${gone} selected account${gone === 1 ? ' is' : 's are'} no longer on this client's file and ${gone === 1 ? 'was' : 'were'} deselected.`);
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
    (ids: string[], kind: 'account' | 'personal' | 'inquiry' = 'account') => {
      const loaded = kind === 'account' ? loadedItemIdsRef.current : loadedNamedIdsRef.current?.[kind];
      return ids.filter(id => loaded?.has(id) ?? true);
    },
    [],
  );

  const handleSelectClient = React.useCallback((client: Client) => {
    loadedClientIdRef.current = null;
    loadedItemIdsRef.current = null;
    loadedNamedIdsRef.current = null;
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
