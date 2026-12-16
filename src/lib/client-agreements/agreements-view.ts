import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import { db } from '@/db/client';
import { agreementTemplates, clientAgreements, clientFeeTerms, clients, serviceEngagements } from '@/db/schema';
import { effectiveCancellationDeadline } from './business-days';
import { cancellationWindow, type CancellationWindowState } from './cancellation-window';

export interface ClientAgreementsView {
  archived: boolean;
  agreements: Array<{
    id: string;
    status: string;
    templateName: string | null;
    templateVersion: string | null;
    sentAt: Date | null;
    signedAt: Date | null;
    cancellationDeadline: Date | null;
    cancellationWindow: CancellationWindowState;
    cancelledAt: Date | null;
    expiresAt: Date | null;
    createdAt: Date | null;
  }>;
  templates: Array<{ id: string; name: string; version: string }>;
  engagements: Array<{ id: string; serviceType: string; feeTerms: 'none' | 'draft' | 'locked'; feeTermsAgreementId: string | null }>;
}

/**
 * Everything the client's Agreements tab needs: the agreements with their Cancellation Window, the active templates,
 * and each active engagement's fee terms state (an agreement can only be sent with terms, ADR 0010). It reads no
 * client contact data. Null when the client does not exist.
 */
export async function loadClientAgreementsView(clientId: string, now: Date): Promise<ClientAgreementsView | null> {
  const [client] = await db.select({ archivedAt: clients.archivedAt }).from(clients).where(eq(clients.id, clientId)).limit(1);
  if (!client) return null;

  const [agreementRows, templates, engagements] = await Promise.all([
    db
      .select({
        id: clientAgreements.id,
        status: clientAgreements.status,
        templateName: agreementTemplates.name,
        templateVersion: clientAgreements.templateVersion,
        sentAt: clientAgreements.sentAt,
        signedAt: clientAgreements.signedAt,
        cancellationDeadline: clientAgreements.cancellationDeadline,
        cancelledAt: clientAgreements.cancelledAt,
        expiresAt: clientAgreements.expiresAt,
        createdAt: clientAgreements.createdAt,
      })
      .from(clientAgreements)
      .leftJoin(agreementTemplates, eq(clientAgreements.templateId, agreementTemplates.id))
      .where(eq(clientAgreements.clientId, clientId))
      .orderBy(desc(clientAgreements.createdAt))
      .limit(50),
    db
      .select({ id: agreementTemplates.id, name: agreementTemplates.name, version: agreementTemplates.version })
      .from(agreementTemplates)
      .where(eq(agreementTemplates.isActive, true))
      .orderBy(desc(agreementTemplates.createdAt)),
    db
      .select({ id: serviceEngagements.id, serviceType: serviceEngagements.serviceType })
      .from(serviceEngagements)
      .where(and(eq(serviceEngagements.clientId, clientId), eq(serviceEngagements.status, 'active')))
      .orderBy(desc(serviceEngagements.openedAt)),
  ]);

  const terms = engagements.length
    ? await db
        .select({ engagementId: clientFeeTerms.serviceEngagementId, status: clientFeeTerms.status, agreementId: clientFeeTerms.clientAgreementId })
        .from(clientFeeTerms)
        .where(and(inArray(clientFeeTerms.serviceEngagementId, engagements.map((row) => row.id)), ne(clientFeeTerms.status, 'superseded')))
    : [];

  return {
    archived: Boolean(client.archivedAt),
    agreements: agreementRows.map((row) => ({
      ...row,
      // Signed agreements show the effective deadline (later of stored and recomputed).
      cancellationDeadline: row.status === 'signed' ? effectiveCancellationDeadline(row) : row.cancellationDeadline,
      status: row.status ?? 'draft',
      cancellationWindow: cancellationWindow(row, now),
    })),
    templates,
    engagements: engagements.map((engagement) => {
      const current = terms.find((row) => row.engagementId === engagement.id);
      return {
        id: engagement.id,
        serviceType: engagement.serviceType,
        feeTerms: current ? (current.status === 'locked' ? 'locked' : 'draft') : 'none',
        feeTermsAgreementId: current?.agreementId ?? null,
      };
    }),
  };
}
