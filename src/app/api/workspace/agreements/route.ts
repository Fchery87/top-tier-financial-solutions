import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { agreementTemplates, clientAgreements, disclosureAcknowledgments, clients, serviceEngagements } from '@/db/schema';
import { and, eq, desc, sql } from 'drizzle-orm';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { DISCLOSURE_TEXTS, REQUIRED_DISCLOSURES_NY } from '@/lib/service-agreement-template';
import { onAgreementSent } from '@/lib/client-requests/hooks';
import { logServerEvent } from '@/lib/server-logger';
import { DECRYPTION_FAILED, decryptClientData, encryptAgreementContent, encryptAgreementFeeTermsSnapshot } from '@/lib/db-encryption';
import {
  extractAgreementPlaceholders,
  fillAgreementTemplate,
  formatAdverseItemsHtml,
  formatAgreementNumber,
  formatTemplatePlaceholderError,
  inspectTemplatePlaceholders,
  multilineTextHtml,
} from '@/lib/agreement-content';
import { COMPANY_NAME } from '@/lib/company';
import { getCompanyDetails } from '@/lib/company-details';
import { loadEffectiveNegativeItemsWithAccounts } from '@/lib/report-view/effective-items';
import { decryptClientName } from '@/lib/client-display-identity';
import { attachTermsToAgreement, describeTermsForAgreement, FeeTermsLockedError } from '@/lib/client-fee-terms-store';
import { parsePagination } from '@/lib/pagination';
import { readJsonBody, validationErrorResponse } from '@/lib/request-validation';
import { z } from 'zod';
import { effectiveCancellationDeadline } from '@/lib/client-agreements/business-days';

class FeeTermsMissing extends Error {}

const templateBodySchema = z.object({
  type: z.literal('template'),
  name: z.string().trim().min(1),
  content: z.string().min(1),
  requiredDisclosures: z.array(z.string()).nullish(),
  cancellationPeriodDays: z.number().int().positive().nullish(),
  version: z.string().nullish(),
  isActive: z.boolean().nullish(),
});

const sendAgreementBodySchema = z.object({
  clientId: z.string().min(1),
  templateId: z.string().min(1),
  // A missing or malformed engagement id gets the specific ENGAGEMENT_REQUIRED answer, not a generic 400.
  serviceEngagementId: z.string().min(1).optional().catch(undefined),
});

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
    const { page, limit, offset } = parsePagination(searchParams, { defaultLimit: 20 });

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
        cancellation_deadline: item.status === 'signed'
          ? effectiveCancellationDeadline({ signedAt: item.signed_at, cancellationDeadline: item.cancellation_deadline })
          : item.cancellation_deadline,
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
    // Peek at the type only to pick the capability before authorizing; the payload is validated below.
    const peek = await request.clone().json().catch(() => null);
    const isTemplate = !peek || peek.type === 'template';
    const capability = isTemplate ? 'templates:write' : 'agreements:write';
    const adminUser = await requireCapability(capability);
    if (!adminUser) {
      return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    }
    if (!peek) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    if (isTemplate) {
      // Create agreement template
      const parsedTemplate = await readJsonBody(request, templateBodySchema);
      if (parsedTemplate.kind === 'malformed_json') {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      if (parsedTemplate.kind === 'invalid_payload') return validationErrorResponse(parsedTemplate);
      const { name, content, requiredDisclosures, cancellationPeriodDays, version, isActive } = parsedTemplate.data;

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
      const parsedSend = await readJsonBody(request, sendAgreementBodySchema);
      if (parsedSend.kind === 'malformed_json') {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      if (parsedSend.kind === 'invalid_payload') return validationErrorResponse(parsedSend);
      const { clientId, templateId, serviceEngagementId } = parsedSend.data;
      // Fee terms come only from the engagement's client_fee_terms (ADR 0010), so the engagement is required.
      if (!serviceEngagementId) {
        return NextResponse.json({
          error: 'Select the service engagement this agreement covers',
          code: 'ENGAGEMENT_REQUIRED',
        }, { status: 400 });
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

      const [engagement] = await db
        .select({ serviceType: serviceEngagements.serviceType })
        .from(serviceEngagements)
        .where(and(eq(serviceEngagements.id, serviceEngagementId), eq(serviceEngagements.clientId, clientId)))
        .limit(1);
      if (!engagement) {
        return NextResponse.json({ error: 'Engagement not found for this client', code: 'ENGAGEMENT_NOT_FOUND' }, { status: 404 });
      }

      const templatePlaceholders = new Set(extractAgreementPlaceholders(template[0].content));
      const placeholderCheck = inspectTemplatePlaceholders(template[0].content);
      if (!placeholderCheck.ok) {
        return NextResponse.json({
          error: formatTemplatePlaceholderError(placeholderCheck),
          code: 'AGREEMENT_PLACEHOLDER_UNKNOWN',
          placeholders: [...placeholderCheck.unknown, ...placeholderCheck.broken],
        }, { status: 409 });
      }

      const pii = decryptClientData(client) as typeof client;
      // decryptClientData returns a sentinel instead of throwing when a key cannot decrypt a field.
      // An agreement is a signed legal record, so never render that sentinel into one.
      if ([
        pii.firstName,
        pii.lastName,
        pii.phone,
        pii.streetAddress,
        pii.city,
        pii.state,
        pii.zipCode,
      ].includes(DECRYPTION_FAILED)) {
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

      const needsCompanyAddress = templatePlaceholders.has('company_address');
      const needsCompanyPhone = templatePlaceholders.has('company_phone');
      let companyDetails = { address: '', phone: '' };
      if (needsCompanyAddress || needsCompanyPhone) {
        companyDetails = await getCompanyDetails();
        const missingCompanyLabels: string[] = [];
        const missingCompanyFields: string[] = [];
        if (needsCompanyAddress && !companyDetails.address) {
          missingCompanyLabels.push('company address');
          missingCompanyFields.push('address');
        }
        if (needsCompanyPhone && !companyDetails.phone) {
          missingCompanyLabels.push('company phone number');
          missingCompanyFields.push('phone');
        }
        if (missingCompanyLabels.length > 0) {
          return NextResponse.json({
            error: `Set your ${missingCompanyLabels.join(' and ')} in Company Details before sending this agreement.`,
            code: 'COMPANY_DETAILS_REQUIRED',
            missing: missingCompanyFields,
          }, { status: 409 });
        }
      }

      let clientAddressHtml = '';
      if (templatePlaceholders.has('client_address')) {
        const street = pii.streetAddress?.trim() ?? '';
        const city = pii.city?.trim() ?? '';
        const state = pii.state?.trim() ?? '';
        const zip = pii.zipCode?.trim() ?? '';
        const missingAddressLabels: string[] = [];
        const missingAddressFields: string[] = [];
        if (!street) {
          missingAddressLabels.push('street address');
          missingAddressFields.push('street_address');
        }
        if (!city) {
          missingAddressLabels.push('city');
          missingAddressFields.push('city');
        }
        if (!state) {
          missingAddressLabels.push('state');
          missingAddressFields.push('state');
        }
        if (!zip) {
          missingAddressLabels.push('ZIP code');
          missingAddressFields.push('zip_code');
        }
        if (missingAddressLabels.length > 0) {
          return NextResponse.json({
            error: `Complete the client's mailing address before sending this agreement (missing: ${missingAddressLabels.join(', ')}).`,
            code: 'CLIENT_ADDRESS_REQUIRED',
            missing: missingAddressFields,
          }, { status: 409 });
        }
        clientAddressHtml = multilineTextHtml(`${street}, ${city}, ${state} ${zip}`);
      }

      let adverseItemsHtml = '';
      if (templatePlaceholders.has('adverse_items_list')) {
        let effectiveItems;
        try {
          effectiveItems = await loadEffectiveNegativeItemsWithAccounts({ clientId });
        } catch (error) {
          logServerEvent({
            level: 'error',
            event: 'server.app.api.workspace.agreements.items.decrypt.failed',
            resourceType: 'client',
            resourceId: clientId,
            error,
          });
          return NextResponse.json({
            error: 'Client adverse item details could not be decrypted; agreement not sent',
            code: 'CLIENT_PII_UNREADABLE',
          }, { status: 500 });
        }
        const hasUnreadableItem = effectiveItems.some((item) => (
          item.creditorName === DECRYPTION_FAILED
          || item.originalCreditor === DECRYPTION_FAILED
          || item.account?.creditorName === DECRYPTION_FAILED
          || item.account?.accountNumber === DECRYPTION_FAILED
          || item.account?.accountNumberUnreadable === true
        ));
        if (hasUnreadableItem) {
          logServerEvent({
            level: 'error',
            event: 'server.app.api.workspace.agreements.items.decrypt.failed',
            resourceType: 'client',
            resourceId: clientId,
          });
          return NextResponse.json({
            error: 'Client adverse item details could not be decrypted; agreement not sent',
            code: 'CLIENT_PII_UNREADABLE',
          }, { status: 500 });
        }
        adverseItemsHtml = formatAdverseItemsHtml(effectiveItems);
      }

      // Create agreement
      const agreementId = crypto.randomUUID();
      const agreementNumber = formatAgreementNumber(agreementId);
      const expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + 7); // Expires in 7 days if not signed
      const sentAt = new Date();
      const sentDate = sentAt.toLocaleDateString('en-US', { timeZone: 'America/New_York' });

      const renderContent = (servicePackageHtml: string) => fillAgreementTemplate(
        template[0].content,
        {
          client_name: `${pii.firstName} ${pii.lastName}`,
          client_email: pii.email,
          client_phone: pii.phone?.trim() || 'Not provided',
          date: sentDate,
          agreement_number: agreementNumber,
          company_name: COMPANY_NAME,
          company_phone: companyDetails.phone,
        },
        {
          service_package: servicePackageHtml,
          company_address: multilineTextHtml(companyDetails.address),
          client_address: clientAddressHtml,
          adverse_items_list: adverseItemsHtml,
        },
      );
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
          // The terms link needs the agreement row, so insert first, then render with the attached prices.
          await tx.insert(clientAgreements).values({ ...baseValues, content: '', feeTermsSnapshot: '' });
          const prices = await attachTermsToAgreement(tx, { engagementId: serviceEngagementId, agreementId, now: sentAt });
          if (!prices) throw new FeeTermsMissing();
          const described = describeTermsForAgreement(prices);
          await tx
            .update(clientAgreements)
            .set({
              content: encryptAgreementContent(renderContent(described.html)),
              feeTermsSnapshot: encryptAgreementFeeTermsSnapshot(described.text),
            })
            .where(eq(clientAgreements.id, agreementId));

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
        if (error instanceof FeeTermsLockedError) {
          return NextResponse.json({
            error: "This engagement's fee terms are locked to an earlier agreement. Revise the terms before sending a new agreement",
            code: 'FEE_TERMS_LOCKED_TO_OTHER_AGREEMENT',
          }, { status: 409 });
        }
        if (error instanceof FeeTermsMissing) {
          return NextResponse.json({
            error: "Set this client's fee terms before sending the agreement",
            code: 'FEE_TERMS_REQUIRED',
          }, { status: 409 });
        }
        throw error;
      }

      // After commit; the hook logs its own failure and never fails the send.
      await onAgreementSent(clientId, serviceEngagementId, sentAt);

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
