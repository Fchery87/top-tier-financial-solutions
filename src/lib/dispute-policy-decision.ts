import { HIGH_RISK_CLAIM_TYPES } from '@/lib/high-risk-claim-registry';

export type ClaimRisk = 'ordinary' | 'high';
export type TargetRecipient = 'bureau' | 'furnisher' | 'collector' | 'creditor' | 'cfpb';

export interface DisputePolicyInput {
  claimType: string;
  bureau?: string | null;
  itemType?: string | null;
  hasEvidencePacket: boolean;
  hasClientFactualConfirmation: boolean;
}

export interface DisputePolicyDecision {
  approved: boolean;
  reasonCodes: string[];
  requiredEvidence: string[];
  claimRisk: ClaimRisk;
  targetRecipient: TargetRecipient;
  violations: string[];
}

export function evaluateDisputePolicy(input: DisputePolicyInput): DisputePolicyDecision {
  const isHighRisk = HIGH_RISK_CLAIM_TYPES.has(input.claimType);
  const requiredEvidence = ['identity_document', 'proof_of_address'];
  const violations: string[] = [];

  if (isHighRisk) {
    requiredEvidence.push('claim_specific_evidence');

    if (!input.hasEvidencePacket) {
      violations.push('High-risk claims require claim-specific evidence.');
    }

    if (!input.hasClientFactualConfirmation) {
      violations.push('High-risk claims require explicit client factual confirmation.');
    }
  }

  return {
    approved: violations.length === 0,
    reasonCodes: [input.claimType],
    requiredEvidence,
    claimRisk: isHighRisk ? 'high' : 'ordinary',
    targetRecipient: 'bureau',
    violations,
  };
}

/** What the request says about who the letter goes to. Every field is optional; the default is a bureau (ADR 0004). */
export interface DisputeRecipientHints {
  targetRecipient?: string | null;
  disputeType?: string | null;
  methodology?: string | null;
  escalationPath?: string | null;
}

const EXPLICIT_RECIPIENTS: Record<string, TargetRecipient> = {
  bureau: 'bureau',
  cfpb: 'cfpb',
  collector: 'collector',
  furnisher: 'furnisher',
  // The wizard calls the furnisher "creditor".
  creditor: 'furnisher',
};

// Dispute types and strategy methodologies whose configured audience is a single non-bureau recipient
// (config/dispute-strategies.yaml). A courtesy direct dispute may go to either, so it falls back to the furnisher.
const STRATEGY_RECIPIENTS: Record<string, TargetRecipient> = {
  direct_creditor: 'furnisher',
  goodwill: 'furnisher',
  direct_dispute: 'furnisher',
  debt_validation: 'collector',
  pay_for_delete: 'collector',
  cease_desist: 'collector',
};

/**
 * Who the letter goes to, derived from the request: an explicit recipient (or escalation path) wins, then the dispute
 * type, then the methodology. With nothing to go on it is a bureau: no direct dispute to a furnisher by default (ADR 0004).
 * Pure: it never reads the database.
 */
export function deriveTargetRecipient(hints: DisputeRecipientHints = {}): TargetRecipient {
  const explicit = [hints.targetRecipient, hints.escalationPath].find((value) => value && Object.hasOwn(EXPLICIT_RECIPIENTS, value));
  if (explicit) return EXPLICIT_RECIPIENTS[explicit];
  for (const value of [hints.disputeType, hints.methodology]) {
    if (value && Object.hasOwn(STRATEGY_RECIPIENTS, value)) return STRATEGY_RECIPIENTS[value];
  }
  return 'bureau';
}

/**
 * True when a stored dispute's letter went to a creditor, furnisher or collector. Such a letter never escalates to a
 * bureau and never counts as a bureau dispute: that bureau was never contacted (its `bureau` column is a placeholder).
 */
export function isCompanyDispute(stored: {
  escalationPath?: string | null;
  disputeType?: string | null;
  methodology?: string | null;
}): boolean {
  const recipient = deriveTargetRecipient(stored);
  return recipient !== 'bureau' && recipient !== 'cfpb';
}

/**
 * The sent letters that decide which round an engagement is on: its bureau letters. Company letters and CFPB
 * complaints count only when it has no bureau letter, so such an engagement is still asked for the report that shows
 * what they removed.
 */
export function roundLetters<T extends Parameters<typeof isBureauDispute>[0]>(rows: readonly T[]): T[] {
  const bureau = rows.filter(row => isBureauDispute(row));
  return bureau.length > 0 ? bureau : [...rows];
}

/** True when a stored dispute's letter went to a bureau: never a company letter or a CFPB complaint. */
export function isBureauDispute(stored: {
  escalationPath?: string | null;
  disputeType?: string | null;
  methodology?: string | null;
  policyDecision?: string | null;
}): boolean {
  if (isCompanyDispute(stored) || stored.escalationPath === 'cfpb') return false;
  try {
    const decision: unknown = JSON.parse(stored.policyDecision ?? 'null');
    return !(decision && typeof decision === 'object' && 'targetRecipient' in decision && decision.targetRecipient === 'cfpb');
  } catch {
    return true;
  }
}

export interface DisputePolicyRequest {
  /** Who the letter is for; omitted means a bureau. */
  recipient?: DisputeRecipientHints;
  reasonCodes: string[];
  hasEvidencePacket: boolean;
  hasClientFactualConfirmation: boolean;
}

/** A goodwill letter to the creditor claims no inaccuracy, so it has no dispute reason to decide on. */
export function isGoodwillRequest(recipient: DisputeRecipientHints = {}): boolean {
  return recipient.methodology === 'goodwill' && deriveTargetRecipient(recipient) === 'furnisher';
}

export const MISSING_REASON_CODE_VIOLATION = 'At least one dispute reason code is required.';

/**
 * Decides dispute policy on the server for a whole request by aggregating the
 * per-claim decisions. Callers never supply the decision (ADR 0001).
 */
export function decideDisputePolicy(request: DisputePolicyRequest): DisputePolicyDecision {
  const reasonCodes = Array.from(new Set(request.reasonCodes.filter(Boolean)));
  const decisions = reasonCodes.map((claimType) => evaluateDisputePolicy({
    claimType,
    hasEvidencePacket: request.hasEvidencePacket,
    hasClientFactualConfirmation: request.hasClientFactualConfirmation,
  }));
  const violations = decisions.flatMap((decision) => decision.violations);
  if (reasonCodes.length === 0 && !isGoodwillRequest(request.recipient)) violations.push(MISSING_REASON_CODE_VIOLATION);

  return {
    approved: violations.length === 0,
    reasonCodes,
    requiredEvidence: Array.from(new Set(
      decisions.length > 0
        ? decisions.flatMap((decision) => decision.requiredEvidence)
        : ['identity_document', 'proof_of_address'],
    )),
    claimRisk: decisions.some((decision) => decision.claimRisk === 'high') ? 'high' : 'ordinary',
    targetRecipient: deriveTargetRecipient(request.recipient),
    violations,
  };
}
