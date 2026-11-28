import type { DeletionChargeStatus } from '@/db/schema';

const ALLOWED: Record<DeletionChargeStatus, readonly DeletionChargeStatus[]> = {
  detected: ['verified', 'rejected', 'needs_review'],
  needs_review: ['verified', 'rejected'],
  verified: ['invoiced', 'rejected', 'waived'],
  invoiced: ['verified', 'reversed'],
  rejected: [],
  reversed: [],
  waived: [],
};

export const BILLABLE_STATUSES: readonly DeletionChargeStatus[] = ['verified', 'invoiced'];

export function canTransition(from: DeletionChargeStatus, to: DeletionChargeStatus): boolean {
  return ALLOWED[from].includes(to);
}
