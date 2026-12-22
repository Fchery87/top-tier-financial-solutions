import * as React from 'react';
import type { DisputeItemKind } from '@/lib/typed-dispute-items';

/** One next-round entry, as `GET /api/workspace/dispute-cycles/[id]` returns it. */
export interface PrefillCycleItem {
  negativeItemId: string;
  /** Absent on a tradeline entry saved before typed items. */
  itemKind?: DisputeItemKind;
  itemId?: string;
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

/** Either a round list, or one secondary agency picked from the client's checklist. */
export interface WizardPrefill {
  clientId: string;
  cycleId?: string;
  bureau?: string;
}

interface UseWizardInitialLoadOptions {
  fetchClients: () => void | Promise<void>;
  fetchReasonCodes: () => void | Promise<void>;
  fetchMethodologies: () => void | Promise<void>;
  /** `?client=&cycle=` from the wizard URL: open the wizard with the round list preselected. */
  prefill?: WizardPrefill | null;
  applyPrefill?: (cycle: PrefillCycle) => void;
  applyBureauPrefill?: (client: PrefillCycleClient, bureau: string) => void;
  onPrefillUnavailable?: (message: string) => void;
}

export const PREFILL_ALREADY_USED = 'This round list was already used';
export const PREFILL_OTHER_CLIENT = 'That round list belongs to a different client';
export const PREFILL_UNAVAILABLE = 'That round list could not be loaded';
export const PREFILL_CLIENT_UNAVAILABLE = 'That client could not be loaded';

export function useWizardInitialLoad({
  fetchClients,
  fetchReasonCodes,
  fetchMethodologies,
  prefill,
  applyPrefill,
  applyBureauPrefill,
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
  const applyBureauRef = React.useRef(applyBureauPrefill);
  React.useEffect(() => {
    applyRef.current = applyPrefill;
    applyBureauRef.current = applyBureauPrefill;
    unavailableRef.current = onPrefillUnavailable;
  });
  const handledKeyRef = React.useRef<string | null>(null);
  const clientId = prefill?.clientId ?? null;
  const cycleId = prefill?.cycleId ?? null;
  const bureau = prefill?.bureau ?? null;

  React.useEffect(() => {
    if (!clientId || !bureau || cycleId) return;
    const key = `${clientId}:${bureau}`;
    if (handledKeyRef.current === key) return;
    handledKeyRef.current = key;

    void (async () => {
      try {
        const response = await fetch(`/api/workspace/clients/${encodeURIComponent(clientId)}`);
        const body = response.ok ? (await response.json()) as { client?: PrefillCycleClient } : null;
        if (!body?.client) {
          unavailableRef.current?.(PREFILL_CLIENT_UNAVAILABLE);
          return;
        }
        applyBureauRef.current?.(body.client, bureau);
      } catch {
        unavailableRef.current?.(PREFILL_CLIENT_UNAVAILABLE);
      }
    })();
  }, [clientId, bureau, cycleId]);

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
