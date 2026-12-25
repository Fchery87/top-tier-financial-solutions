/**
 * Who a creditor, collector or CFPB letter went to, or null for a bureau letter. Such a dispute still stores a bureau,
 * which was never contacted, so lists show this instead.
 */
export function companyRecipientLabel(dispute: {
  target_recipient?: string | null;
  company_letter?: boolean;
  creditor_name?: string | null;
}): string | null {
  if (dispute.target_recipient === 'cfpb') return 'CFPB';
  if (!dispute.company_letter) return null;
  const kind = dispute.target_recipient === 'collector' ? 'Collector' : 'Creditor';
  return dispute.creditor_name ? `${kind}: ${dispute.creditor_name}` : kind;
}
