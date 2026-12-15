import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { loadClientAgreementsView } from '@/lib/client-agreements/agreements-view';
import { logServerEvent } from '@/lib/server-logger';

const iso = (value: Date | null) => (value ? value.toISOString() : null);

/** The client's Agreements tab: agreements and their Cancellation Window, active templates, engagement fee terms. */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const staff = await requireCapability('agreements:read');
  if (!staff) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const { id: clientId } = await params;
  try {
    const view = await loadClientAgreementsView(clientId, new Date());
    if (!view) return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    return NextResponse.json({
      archived: view.archived,
      agreements: view.agreements.map((row) => ({
        id: row.id,
        status: row.status,
        template_name: row.templateName,
        template_version: row.templateVersion,
        sent_at: iso(row.sentAt),
        signed_at: iso(row.signedAt),
        cancellation_deadline: iso(row.cancellationDeadline),
        cancellation_window: row.cancellationWindow,
        cancelled_at: iso(row.cancelledAt),
        expires_at: iso(row.expiresAt),
        created_at: iso(row.createdAt),
      })),
      templates: view.templates,
      engagements: view.engagements.map((row) => ({
        id: row.id,
        service_type: row.serviceType,
        fee_terms: row.feeTerms,
        fee_terms_agreement_id: row.feeTermsAgreementId,
      })),
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.agreements.get.error', error, resourceType: 'client', resourceId: clientId });
    return NextResponse.json({ error: 'Failed to load agreements' }, { status: 500 });
  }
}
