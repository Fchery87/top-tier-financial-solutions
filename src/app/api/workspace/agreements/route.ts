import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { agreementTemplates, clientAgreements, disclosureAcknowledgments, clients, serviceEngagements } from '@/db/schema';
import { and, eq, desc, sql } from 'drizzle-orm';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { DISCLOSURE_TEXTS, REQUIRED_DISCLOSURES_NY } from '@/lib/service-agreement-template';
import { onAgreementSent } from '@/lib/client-requests/hooks';
import { logServerEvent } from '@/lib/server-logger';
import { loadFeePlan } from '@/lib/billing-facts';
import { DECRYPTION_FAILED, decryptClientData } from '@/lib/db-encryption';
import { feeTermsHtml, fillAgreementTemplate, renderFeeTerms } from '@/lib/agreement-content';
import { decryptClientName } from '@/lib/client-display-identity';
import { attachTermsToAgreement, describeTermsForAgreement } from '@/lib/client-fee-terms-store';

class FeeTermsMissing extends Error {}

// GET - List agreement templates or client agreements
export async function GET(request: NextRequest) {
  try {
    const adminUser = await requireCapability('agreements:read');
    if (!adminUser) {
      return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    }

    const { searchParams } = new URL(request.url);
    const type = searchParams.get('type') || 'templates'; // 'templates' or 'agreements'
    const clientId = searchParams.get('client_id');
    const page = parseInt(searchParams.get('page') || '1');
    const limit = parseInt(searchParams.get('limit') || '20');
    const offset = (page - 1) * limit;

    if (type === 'templates') {
      const items = await db
        .select()
        .from(agreementTemplates)
        .orderBy(desc(agreementTemplates.createdAt))
        .limit(limit)
        .offset(offset);

      const countResult = await db
        .select({ count: sql<number>`count(*)` })
        .from(agreementTemplates);

      return NextResponse.json({
        items,
        total: Number(countResult[0].count),
        page,
        limit,
      });
    } else {
      // Client agreements
      let query = db
        .select({
          id: clientAgreements.id,
          client_id: clientAgreements.clientId,
          template_id: clientAgreements.templateId,
          template_version: clientAgreements.templateVersion,
          status: clientAgreements.status,
          signed_at: clientAgreements.signedAt,
          cancellation_deadline: clientAgreements.cancellationDeadline,
          cancelled_at: clientAgreements.cancelledAt,
          sent_at: clientAgreements.sentAt,
          expires_at: clientAgreements.expiresAt,
          created_at: clientAgreements.createdAt,
          client_first_name: clients.firstName,
          client_last_name: clients.lastName,
          client_email: clients.email,
        })
        .from(clientAgreements)
        .leftJoin(clients, eq(clientAgreements.clientId, clients.id))
        .orderBy(desc(clientAgreements.createdAt))
        .limit(limit)
        .offset(offset);

      if (clientId) {
        query = query.where(eq(clientAgreements.clientId, clientId)) as typeof query;
      }

      const items = (await query).map(({ client_first_name, client_last_name, ...item }) => ({
        ...item,
        client_name: decryptClientName(client_first_name, client_last_name).fullName,
      }));

      return NextResponse.json({
        items,
        page,
        limit,
      });
    }
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.agreements.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch agreements' }, { status: 500 });
  }
}

// POST - Create agreement template or send agreement to client
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null);
    const capability = body?.type === 'template' || !body ? 'templates:write' : 'agreements:write';
    const adminUser = await requireCapability(capability);
    if (!adminUser) {
      return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    }
    if (!body) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const { type } = body;

    if (type === 'template') {
      // Create agreement template
      const { name, content, requiredDisclosures, cancellationPeriodDays, version, isActive } = body;

      if (!name || !content) {
        return NextResponse.json({ error: 'Name and content are required' }, { status: 400 });
      }

      const id = crypto.randomUUID();
      await db.insert(agreementTemplates).values({
        id,
        name,
        version: version || '1.0',
        content,
        requiredDisclosures: requiredDisclosures ? JSON.stringify(requiredDisclosures) : null,
        cancellationPeriodDays: cancellationPeriodDays || 3,
        isActive: isActive ?? true,
      });

      return NextResponse.json({ id, message: 'Template created successfully' });
    } else {
      // Send agreement to client
      const { clientId, templateId, serviceEngagementId } = body;

      if (!clientId || !templateId) {
        return NextResponse.json({ error: 'Client ID and template ID are required' }, { status: 400 });
      }

      // Get template
      const template = await db
        .select()
        .from(agreementTemplates)
        .where(eq(agreementTemplates.id, templateId))
        .limit(1);

      if (!template.length) {
        return NextResponse.json({ error: 'Template not found' }, { status: 404 });
      }

      const [client] = await db
        .select()
        .from(clients)
        .where(eq(clients.id, clientId))
        .limit(1);

      if (!client) {
        return NextResponse.json({ error: 'Client not found' }, { status: 404 });
      }

      const feePlan = await loadFeePlan(clientId);
      if (!feePlan) {
        return NextResponse.json({
          error: 'Set a fee plan on the client Billing tab before sending an agreement',
          code: 'FEE_PLAN_REQUIRED',
        }, { status: 409 });
      }

      let engagementType: 'credit_audit' | 'credit_restoration' | null = null;
      if (typeof serviceEngagementId === 'string' && serviceEngagementId) {
        const [engagement] = await db
          .select({ serviceType: serviceEngagements.serviceType })
          .from(serviceEngagements)
          .where(and(eq(serviceEngagements.id, serviceEngagementId), eq(serviceEngagements.clientId, clientId)))
          .limit(1);
        if (!engagement) {
          return NextResponse.json({ error: 'Engagement not found for this client', code: 'ENGAGEMENT_NOT_FOUND' }, { status: 404 });
        }
        engagementType = engagement.serviceType;
      }
      let usesItemTerms = feePlan.feeModel === 'pay_per_delete' || engagementType === 'credit_audit';
      if (!usesItemTerms && !engagementType) {
        // Never fall back to the flat-fee path for a client who has an audit engagement that needs item terms.
        const [auditEngagement] = await db
          .select({ id: serviceEngagements.id })
          .from(serviceEngagements)
          .where(and(
            eq(serviceEngagements.clientId, clientId),
            eq(serviceEngagements.status, 'active'),
            eq(serviceEngagements.serviceType, 'credit_audit'),
          ))
          .limit(1);
        usesItemTerms = Boolean(auditEngagement);
      }
      if (usesItemTerms && !engagementType) {
        return NextResponse.json({
          error: 'Select the service engagement this agreement covers',
          code: 'ENGAGEMENT_REQUIRED',
        }, { status: 400 });
      }

      const pii = decryptClientData(client) as typeof client;
      // decryptClientData returns a sentinel instead of throwing when a key cannot decrypt a field.
      // An agreement is a signed legal record, so never render that sentinel into one.
      if ([pii.firstName, pii.lastName, pii.phone].includes(DECRYPTION_FAILED)) {
        logServerEvent({
          level: 'error',
          event: 'server.app.api.workspace.agreements.client.decrypt.failed',
          resourceType: 'client',
          resourceId: clientId,
        });
        return NextResponse.json({
          error: 'Client details could not be decrypted; agreement not sent',
          code: 'CLIENT_PII_UNREADABLE',
        }, { status: 500 });
      }
      const renderContent = (servicePackageHtml: string) => fillAgreementTemplate(
        template[0].content,
        {
          client_name: `${pii.firstName} ${pii.lastName}`,
          client_email: pii.email,
          client_phone: pii.phone || '',
          date: new Date().toLocaleDateString('en-US'),
          company_name: 'Top Tier Financial Solutions',
        },
        { service_package: servicePackageHtml },
      );

      // Create agreement
      const agreementId = crypto.randomUUID();
      const expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + 7); // Expires in 7 days if not signed
      const sentAt = new Date();
      const baseValues = {
        id: agreementId,
        clientId,
        templateId,
        templateVersion: template[0].version,
        status: 'pending' as const,
        sentAt,
        sentById: adminUser.id,
        expiresAt,
      };

      try {
        await db.transaction(async (tx) => {
          if (usesItemTerms) {
            // The terms link needs the agreement row, so insert first, then render with the attached prices.
            await tx.insert(clientAgreements).values({ ...baseValues, content: '', feeTermsSnapshot: '' });
            const prices = await attachTermsToAgreement(tx, { engagementId: serviceEngagementId, agreementId, now: sentAt });
            if (!prices) throw new FeeTermsMissing();
            const described = describeTermsForAgreement(prices);
            await tx
              .update(clientAgreements)
              .set({ content: renderContent(described.html), feeTermsSnapshot: described.text })
              .where(eq(clientAgreements.id, agreementId));
          } else {
            const feeTermsSnapshot = renderFeeTerms(feePlan);
            await tx.insert(clientAgreements).values({
              ...baseValues,
              content: renderContent(feeTermsHtml(feeTermsSnapshot)),
              feeTermsSnapshot,
            });
          }

          // Create disclosure acknowledgment records (NY GBL Article 28-BB compliant)
          const disclosures = template[0].requiredDisclosures 
            ? JSON.parse(template[0].requiredDisclosures) 
            : REQUIRED_DISCLOSURES_NY;

          for (const disclosureType of disclosures) {
            await tx.insert(disclosureAcknowledgments).values({
              id: crypto.randomUUID(),
              agreementId,
              disclosureType,
              disclosureText: DISCLOSURE_TEXTS[disclosureType as keyof typeof DISCLOSURE_TEXTS] || disclosureType,
              acknowledged: false,
            });
          }
        });
      } catch (error) {
        if (error instanceof FeeTermsMissing) {
          return NextResponse.json({
            error: "Set this client's fee terms before sending the agreement",
            code: 'FEE_TERMS_REQUIRED',
          }, { status: 409 });
        }
        throw error;
      }

      // After commit; the hook logs its own failure and never fails the send.
      await onAgreementSent(clientId, typeof serviceEngagementId === 'string' && serviceEngagementId ? serviceEngagementId : null, sentAt);

      return NextResponse.json({ 
        id: agreementId, 
        message: 'Agreement sent to client successfully' 
      });
    }
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.agreements.error', error: error });
    return NextResponse.json({ error: 'Failed to create agreement' }, { status: 500 });
  }
}
