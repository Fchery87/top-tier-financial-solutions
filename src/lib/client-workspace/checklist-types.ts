import type { RequiredDocStatus } from '@/lib/client-workspace/stage-steps';

export interface GateCheck {
  key: string;
  label: string;
  source: 'derived' | 'attested';
  passed: boolean;
  checked_at: string | null;
  notes: string | null;
}

/** One active engagement's Compliance Gate. */
export interface EngagementGate {
  engagementId: string;
  serviceType: string;
  checks: GateCheck[];
}

export interface RequiredDocumentRow {
  key: 'government_id' | 'proof_of_address' | 'signed_agreement';
  label: string;
  status: RequiredDocStatus;
}

export interface ChecklistCardsProps {
  clientId: string;
  /** Every active engagement's gate; an empty list means no active engagement, null that the viewer may not read gates. */
  gates: EngagementGate[] | null;
  /** Computed on the server (agreements:write). The API enforces it regardless. */
  canAttest: boolean;
  /** Computed on the server (clients:write). The API enforces it regardless. */
  canWrite: boolean;
  /** Steps for the primary engagement's current stage. */
  steps: Array<{ key: string; label: string; done: boolean }>;
  documents: RequiredDocumentRow[];
  /** Plain-text staff note when the latest round is too old for an automatic re-import request; otherwise null. */
  staleRoundNote?: string | null;
}
