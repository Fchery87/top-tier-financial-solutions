import * as React from 'react';

/** One next-round entry, as `GET /api/workspace/dispute-cycles/[id]` returns it. */
export interface PrefillCycleItem {
  negativeItemId: string;
  bureaus: string[];
  reasonCode: string;
  reasonText: string;
  evidenceDocumentIds: string[];
}

/** The display fields of the cycle's client, for selecting it without the client list. */
export interface PrefillCycleClient {
  id: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  phone: string | null;
  status: string;
}

export interface PrefillCycle {
  id: string;
  status: string;
  clientId: string;
  cycleNumber?: number;
  client?: PrefillCycleClient | null;
  items: PrefillCycleItem[];
}

export interface WizardPrefill {
  clientId: string;
  cycleId: string;
}

interface UseWizardInitialLoadOptions {
  fetchClients: () => void | Promise<void>;
  fetchReasonCodes: () => void | Promise<void>;
  fetchMethodologies: () => void | Promise<void>;
  /** `?client=&cycle=` from the wizard URL: open the wizard with the round list preselected. */
  prefill?: WizardPrefill | null;
  applyPrefill?: (cycle: PrefillCycle) => void;
  onPrefillUnavailable?: (message: string) => void;
}

export const PREFILL_ALREADY_USED = 'This round list was already used';
export const PREFILL_OTHER_CLIENT = 'That round list belongs to a different client';
export const PREFILL_UNAVAILABLE = 'That round list could not be loaded';

export function useWizardInitialLoad({
  fetchClients,
  fetchReasonCodes,
  fetchMethodologies,
  prefill,
  applyPrefill,
  onPrefillUnavailable,
}: UseWizardInitialLoadOptions) {
  React.useEffect(() => {
    void fetchClients();
    void fetchReasonCodes();
    void fetchMethodologies();
  }, [fetchClients, fetchReasonCodes, fetchMethodologies]);

  // The callbacks may change every render; the cycle is fetched once per prefill.
  const applyRef = React.useRef(applyPrefill);
  const unavailableRef = React.useRef(onPrefillUnavailable);
  React.useEffect(() => {
    applyRef.current = applyPrefill;
    unavailableRef.current = onPrefillUnavailable;
  });
  const handledKeyRef = React.useRef<string | null>(null);
  const clientId = prefill?.clientId ?? null;
  const cycleId = prefill?.cycleId ?? null;

  React.useEffect(() => {
    if (!clientId || !cycleId) return;
    const key = `${clientId}:${cycleId}`;
    if (handledKeyRef.current === key) return;
    handledKeyRef.current = key;

    // No cancellation: a StrictMode remount must not drop the one fetch it made.
    void (async () => {
      try {
        const response = await fetch(`/api/workspace/dispute-cycles/${encodeURIComponent(cycleId)}`);
        if (!response.ok) {
          unavailableRef.current?.(PREFILL_UNAVAILABLE);
          return;
        }
        const cycle = (await response.json()) as PrefillCycle;
        if (cycle.clientId !== clientId) {
          unavailableRef.current?.(PREFILL_OTHER_CLIENT);
          return;
        }
        if (cycle.status !== 'draft') {
          unavailableRef.current?.(PREFILL_ALREADY_USED);
          return;
        }
        applyRef.current?.(cycle);
      } catch {
        unavailableRef.current?.(PREFILL_UNAVAILABLE);
      }
    })();
  }, [clientId, cycleId]);
}
