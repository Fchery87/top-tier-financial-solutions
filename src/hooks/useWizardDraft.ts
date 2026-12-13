// In-memory dispute wizard draft state.
//
// Drafts contain client names, IDs, selected items and dispute instructions, so they are
// never written to localStorage, sessionStorage or sent to a server stub. They live only in
// module memory for the current page session and vanish on reload.
import { useCallback, useEffect, useRef, useState } from 'react';

export interface WizardDraftData {
  // Step 1: Client Selection
  selectedClientId?: string | null;
  clientSearch?: string;

  // Step 2: Item Selection
  selectedItems?: string[];
  selectedPersonalItems?: string[];
  selectedInquiryItems?: string[];
  activeTab?: 'tradelines' | 'personal' | 'inquiries';
  itemDisputeInstructions?: Map<string, { itemId: string; instructionType: 'preset' | 'custom'; presetCode?: string; customText?: string; reasonCode?: string }>;

  // Step 3: Configuration
  disputeRound?: number;
  targetRecipient?: 'bureau' | 'creditor' | 'collector' | 'cfpb';
  selectedBureaus?: string[];
  generationMethod?: 'ai' | 'template';
  combineItemsPerBureau?: boolean;
  selectedMethodology?: string;
  requestManualReview?: boolean;
  selectedEvidenceIds?: string[];

  // Other state
  currentStep?: number;
  selectedReasonCodes?: string[];
}

export interface DraftMetadata {
  draftId: string;
  clientId?: string;
  clientName?: string;
  createdAt: string;
  lastSavedAt: string;
  itemCount: number;
  currentStep: number;
}

const AUTO_SAVE_INTERVAL = 30000; // 30 seconds

let memoryDraft: WizardDraftData | null = null;
let memoryMetadata: DraftMetadata | null = null;

/**
 * Drops the in-memory draft. Called by `AuthProvider` when the session ends or changes user,
 * because sign-out uses client-side navigation and module memory would otherwise survive it.
 */
export function clearWizardDraftMemory(): void {
  memoryDraft = null;
  memoryMetadata = null;
}

function matchesClient(draft: WizardDraftData, clientId?: string | null): boolean {
  return !clientId || draft.selectedClientId === clientId;
}

/**
 * Hook for managing dispute wizard draft state held in memory only.
 */
export function useWizardDraft(clientId?: string | null) {
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  const [draftExists, setDraftExists] = useState(false);
  const autoSaveTimerRef = useRef<NodeJS.Timeout | null>(null);

  const loadDraft = useCallback((): WizardDraftData | null => {
    if (!memoryDraft || !matchesClient(memoryDraft, clientId)) return null;

    setDraftLoaded(true);
    setDraftExists(true);
    if (memoryMetadata) setLastSavedAt(new Date(memoryMetadata.lastSavedAt));

    return memoryDraft;
  }, [clientId]);

  const saveDraft = useCallback(
    async (data: WizardDraftData, metadata?: Partial<DraftMetadata>) => {
      const now = new Date();
      setLastSavedAt(now);

      memoryDraft = data;
      memoryMetadata = {
        draftId: `draft-${clientId || 'unknown'}-${now.getTime()}`,
        clientId: data.selectedClientId || clientId || undefined,
        clientName: metadata?.clientName,
        createdAt: metadata?.createdAt || now.toISOString(),
        lastSavedAt: now.toISOString(),
        itemCount: (data.selectedItems?.length || 0) + (data.selectedPersonalItems?.length || 0) + (data.selectedInquiryItems?.length || 0),
        currentStep: data.currentStep || 1,
      };
    },
    [clientId]
  );

  const setupAutoSave = useCallback(
    (data: WizardDraftData, metadata?: Partial<DraftMetadata>) => {
      if (autoSaveTimerRef.current) {
        clearInterval(autoSaveTimerRef.current);
      }

      autoSaveTimerRef.current = setInterval(() => {
        void saveDraft(data, metadata);
      }, AUTO_SAVE_INTERVAL);
    },
    [saveDraft]
  );

  const clearDraft = useCallback(() => {
    clearWizardDraftMemory();
    setDraftExists(false);
    setLastSavedAt(null);
  }, []);

  const getLastSavedText = useCallback((): string => {
    if (!lastSavedAt) return 'Never';

    const now = new Date();
    const diffMs = now.getTime() - lastSavedAt.getTime();
    const diffSecs = Math.floor(diffMs / 1000);
    const diffMins = Math.floor(diffSecs / 60);

    if (diffSecs < 60) return 'Just now';
    if (diffMins < 60) return `${diffMins} minute${diffMins === 1 ? '' : 's'} ago`;

    const diffHours = Math.floor(diffMins / 60);
    if (diffHours < 24) return `${diffHours} hour${diffHours === 1 ? '' : 's'} ago`;

    return lastSavedAt.toLocaleString();
  }, [lastSavedAt]);

  useEffect(() => {
    return () => {
      if (autoSaveTimerRef.current) {
        clearInterval(autoSaveTimerRef.current);
      }
    };
  }, []);

  return {
    draftLoaded,
    draftExists,
    loadDraft,
    saveDraft,
    setupAutoSave,
    clearDraft,
    lastSavedAt,
    getLastSavedText,
  };
}

/** Returns the in-memory draft, or null when none exists or it belongs to another client. */
export async function recoverWizardDraft(clientId?: string): Promise<WizardDraftData | null> {
  if (!memoryDraft || !matchesClient(memoryDraft, clientId)) return null;
  return memoryDraft;
}

/** Returns the in-memory draft metadata. */
export function getDraftMetadata(): DraftMetadata | null {
  return memoryMetadata;
}

/** True when an in-memory draft exists for the client (or any client when omitted). */
export function hasDraft(clientId?: string): boolean {
  return memoryDraft !== null && matchesClient(memoryDraft, clientId);
}
