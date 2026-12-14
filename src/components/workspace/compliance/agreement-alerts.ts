export interface ComplianceAlert {
  type: 'warning' | 'error' | 'info';
  title: string;
  description: string;
  action?: {
    label: string;
    href: string;
  };
}

export interface AgreementRow {
  client_id: string;
  client_name: string | null;
  status: string;
  cancellation_deadline: string | null;
}

const MAX_CLIENT_ALERTS = 5;

/** Where staff see a client's agreement status (the Overview checklist) until a client Agreements tab exists. */
export function clientAgreementsHref(clientId: string): string {
  return `/workspace/clients/${encodeURIComponent(clientId)}/overview`;
}

/**
 * One alert per agreement that needs attention (awaiting signature, or signed and still inside the
 * Cancellation Window), each linking to that client. Capped, with a summary alert for the rest.
 */
export function buildAgreementAlerts(agreements: AgreementRow[], now: Date): ComplianceAlert[] {
  const alerts: ComplianceAlert[] = [];
  for (const agreement of agreements) {
    const name = agreement.client_name || 'Unnamed client';
    const action = { label: 'Open client', href: clientAgreementsHref(agreement.client_id) };
    if (agreement.status === 'pending') {
      alerts.push({
        type: 'warning',
        title: `Agreement awaiting signature: ${name}`,
        description: 'The client was sent an agreement but has not signed it yet.',
        action,
      });
    } else if (
      agreement.status === 'signed'
      && agreement.cancellation_deadline
      && new Date(agreement.cancellation_deadline).getTime() > now.getTime()
    ) {
      alerts.push({
        type: 'info',
        title: `Agreement in Cancellation Window: ${name}`,
        description: 'Signed, but still within the 3-business-day CROA cancellation period. No work or billing yet.',
        action,
      });
    }
  }
  if (alerts.length <= MAX_CLIENT_ALERTS) return alerts;
  const rest = alerts.length - MAX_CLIENT_ALERTS;
  return [
    ...alerts.slice(0, MAX_CLIENT_ALERTS),
    {
      type: 'info',
      title: `${rest} more agreement${rest === 1 ? '' : 's'} need attention`,
      description: 'Open each client from the Clients list to review the agreement status.',
      action: { label: 'View Clients', href: '/workspace/clients' },
    },
  ];
}
