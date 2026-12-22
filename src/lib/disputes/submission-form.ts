// Client-safe helpers for the screens that record Submission Tracking. No server imports.
import { COMPLIANCE_GATE_CHECKS } from '@/lib/compliance-gate';

export const SUBMISSION_METHODS = [
  { value: 'online', label: 'Online portal' },
  { value: 'certified_mail', label: 'Certified mail' },
  { value: 'regular_mail', label: 'Regular mail' },
  { value: 'email', label: 'Email' },
] as const;

/**
 * Who the letter actually went to: the bureau, the CFPB, or else the creditor or collector it was addressed to. Empty
 * when the target is unknown, so staff type it instead of recording a guess.
 */
export function defaultSubmissionRecipient(input: {
  targetRecipient: string | null | undefined;
  bureau: string;
  creditorName: string | null | undefined;
}): string {
  if (input.targetRecipient === 'cfpb') return 'CFPB';
  if (!input.targetRecipient) return '';
  if (input.targetRecipient === 'bureau') return input.bureau;
  return input.creditorName?.trim() ?? '';
}

/** A refused send (409) as words: the server's message and the label of each unmet check. */
export function readSubmissionRefusal(body: unknown, fallback: string): { message: string; blockers: string[] } {
  const payload = (body && typeof body === 'object' ? body : {}) as { error?: unknown; blocking_checks?: unknown };
  const labels = new Map<string, string>(COMPLIANCE_GATE_CHECKS.map((check) => [check.key, check.label]));
  const blockers = Array.isArray(payload.blocking_checks)
    ? payload.blocking_checks
      .filter((key): key is string => typeof key === 'string')
      .map((key) => labels.get(key) ?? (key === 'submission_date' ? 'Send date cannot be in the future' : key.replace(/_/g, ' ')))
    : [];
  return { message: typeof payload.error === 'string' && payload.error ? payload.error : fallback, blockers };
}
