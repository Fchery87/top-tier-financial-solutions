export type ReturnReason = {
  code: string;
  label: string;
  retryable: boolean;
  channel: 'ach' | 'demand_draft';
};

/** Staff pick from this list when recording a return. Anything not listed is never retried. */
export const RETURN_REASONS: readonly ReturnReason[] = [
  { code: 'R01', label: 'Insufficient funds', retryable: true, channel: 'ach' },
  { code: 'R09', label: 'Uncollected funds', retryable: true, channel: 'ach' },
  { code: 'R02', label: 'Account closed', retryable: false, channel: 'ach' },
  { code: 'R03', label: 'No account or unable to locate', retryable: false, channel: 'ach' },
  { code: 'R04', label: 'Invalid account number', retryable: false, channel: 'ach' },
  { code: 'R05', label: 'Unauthorized debit to consumer account', retryable: false, channel: 'ach' },
  { code: 'R07', label: 'Authorization revoked by customer', retryable: false, channel: 'ach' },
  { code: 'R08', label: 'Payment stopped', retryable: false, channel: 'ach' },
  { code: 'R10', label: 'Customer advises not authorized', retryable: false, channel: 'ach' },
  { code: 'R29', label: 'Corporate customer advises not authorized', retryable: false, channel: 'ach' },
  { code: 'DRAFT_NSF', label: 'Insufficient funds', retryable: true, channel: 'demand_draft' },
  { code: 'DRAFT_UNCOLLECTED', label: 'Uncollected funds', retryable: true, channel: 'demand_draft' },
  { code: 'DRAFT_CLOSED', label: 'Account closed', retryable: false, channel: 'demand_draft' },
  { code: 'DRAFT_STOP', label: 'Payment stopped', retryable: false, channel: 'demand_draft' },
  { code: 'DRAFT_UNAUTHORIZED', label: 'Customer says not authorized', retryable: false, channel: 'demand_draft' },
  { code: 'DRAFT_INVALID_ACCOUNT', label: 'Invalid account', retryable: false, channel: 'demand_draft' },
  { code: 'DRAFT_OTHER', label: 'Other reason', retryable: false, channel: 'demand_draft' },
];

export function classifyReturn(code: string): { known: boolean; retryable: boolean } {
  const reason = RETURN_REASONS.find((candidate) => candidate.code === code);
  return reason ? { known: true, retryable: reason.retryable } : { known: false, retryable: false };
}
