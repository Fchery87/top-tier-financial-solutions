/** Dispute statuses that never count as a sent round: unsent work and disputes taken back. */
export const NOT_SENT_STATUSES = ['draft', 'ready', 'withdrawn', 'cancelled'];

/** A dispute counts as sent when it has a send date and its status is not one of NOT_SENT_STATUSES. */
export function isSentDispute(dispute: { sentAt: Date | null; status: string | null }): boolean {
  return dispute.sentAt !== null && !(dispute.status && NOT_SENT_STATUSES.includes(dispute.status));
}
