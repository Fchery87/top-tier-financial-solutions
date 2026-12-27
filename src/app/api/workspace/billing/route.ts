import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { invoices, clients } from '@/db/schema';
import { eq, desc, sql } from 'drizzle-orm';
import { headers } from 'next/headers';
import { describeBlocker } from '@/lib/billing-readiness';
import { createInvoice } from '@/lib/billing-store';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { formatClientDisplayIdentity } from '@/lib/client-display-identity';
import { logServerEvent } from '@/lib/server-logger';
import { parsePagination } from '@/lib/pagination';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { noEncryptedInput, readJsonBody, validationErrorResponse } from '@/lib/request-validation';
import { readableOptionalTextOrNotice } from '@/lib/db-encryption';
import { z } from 'zod';

const createInvoiceBodySchema = z.object({
  type: z.literal('invoice').optional(),
  clientId: z.string().trim().min(1),
  serviceEngagementId: z.string().trim().min(1),
  servicesRenderedEventId: z.string().nullish(),
  invoiceServiceType: z.string().nullish(),
  // createInvoice owns amount validation (AMOUNT_INVALID / AMOUNT_DIFFERS_FROM_FEE_TERMS).
  amount: z.unknown().optional(),
  description: noEncryptedInput(z.string().nullish()),
  dueDate: z.union([z.string(), z.number()]).nullish(),
});

// GET - List invoices. Pricing lives in fee schedules and client fee terms (ADR 0010); the legacy
// fee configuration and billing profile listings are retired.
export async function GET(request: NextRequest) {
  try {
    const adminUser = await requireCapability('billing:client');
    if (!adminUser) {
      return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
    }

    const { searchParams } = new URL(request.url);
    const clientId = searchParams.get('client_id');
    const { page, limit, offset } = parsePagination(searchParams, { defaultLimit: 20 });

    let query = db
      .select({
        id: invoices.id,
        client_id: invoices.clientId,
        invoice_number: invoices.invoiceNumber,
        amount: invoices.amount,
        status: invoices.status,
        services_rendered: invoices.servicesRendered,
        services_rendered_at: invoices.servicesRenderedAt,
        description: invoices.description,
        due_date: invoices.dueDate,
        paid_at: invoices.paidAt,
        payment_method: invoices.paymentMethod,
        created_at: invoices.createdAt,
        client_first_name: clients.firstName,
        client_last_name: clients.lastName,
        client_email: clients.email,
      })
      .from(invoices)
      .leftJoin(clients, eq(invoices.clientId, clients.id))
      .orderBy(desc(invoices.createdAt))
      .limit(limit)
      .offset(offset);

    if (clientId) {
      query = query.where(eq(invoices.clientId, clientId)) as typeof query;
    }

    const items = await query;

    // The list carries decrypted client names and emails: audit one read per distinct client, and
    // fail closed (500 below) when the audit cannot be written.
    const requestId = request.headers.get('x-request-id') ?? 'unavailable';
    const readClientIds = [...new Set(items.map((item) => item.client_id).filter((id): id is string => Boolean(id)))];
    for (const readClientId of readClientIds) {
      await recordSensitiveRead(db, {
        kind: 'client_record',
        actorUserId: adminUser.id,
        clientId: readClientId,
        route: request.nextUrl.pathname,
        requestId,
      });
    }
    const formattedItems = items.map(({ client_first_name, client_last_name, client_email, ...item }) => ({
      ...item,
      description: readableOptionalTextOrNotice(item.description),
      ...formatClientDisplayIdentity({
        firstName: client_first_name,
        lastName: client_last_name,
        email: client_email,
      }),
    }));

    const stats = await db
      .select({
        total_invoices: sql<number>`COUNT(*)`,
        total_revenue: sql<number>`COALESCE(SUM(CASE WHEN status = 'paid' THEN amount ELSE 0 END), 0)`,
        pending_amount: sql<number>`COALESCE(SUM(CASE WHEN status = 'pending' THEN amount ELSE 0 END), 0)`,
      })
      .from(invoices);

    return NextResponse.json({
      items: formattedItems,
      stats: stats[0],
      page,
      limit,
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.billing.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch billing data' }, { status: 500 });
  }
}

// POST - Create a Credit Audit invoice from its services-rendered event. Credit Restoration is billed
// through round invoices of verified deletion charges (`/api/workspace/clients/[id]/round-invoices`).
export async function POST(request: NextRequest) {
  try {
    const adminUser = await requireCapability('billing:client');
    if (!adminUser) {
      return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
    }
    const peek = await request.clone().json().catch(() => null);
    if (!peek || typeof peek !== 'object') {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    if (peek.type !== undefined && peek.type !== 'invoice') {
      // fee_config and billing_profile records were retired with the legacy fee plans (ADR 0010).
      return NextResponse.json({ error: 'Unsupported billing record type', code: 'BILLING_TYPE_RETIRED' }, { status: 410 });
    }

    const headersList = await headers();
    const ipAddress = headersList.get('x-forwarded-for')?.split(',')[0]?.trim() || null;

    // feeModel and resultVerified in the body are deliberately ignored: payability comes from stored facts.
    const parsedBody = await readJsonBody(request, createInvoiceBodySchema);
    if (parsedBody.kind === 'malformed_json') {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    if (parsedBody.kind === 'invalid_payload') return validationErrorResponse(parsedBody);
    const { clientId, serviceEngagementId, servicesRenderedEventId, invoiceServiceType, amount, description, dueDate } = parsedBody.data;

    const parsedDueDate = dueDate ? new Date(dueDate) : null;
    if (parsedDueDate && Number.isNaN(parsedDueDate.getTime())) {
      return NextResponse.json({ error: 'Due date must be a date' }, { status: 400 });
    }

    const created = await createInvoice({
      clientId,
      serviceEngagementId,
      servicesRenderedEventId: servicesRenderedEventId ?? null,
      invoiceServiceType: invoiceServiceType ?? null,
      amountCents: amount,
      description: description?.trim() ? description.trim() : null,
      dueDate: parsedDueDate,
      actorUserId: adminUser.id,
      ipAddress,
      now: new Date(),
    });

    if (created.result === 'rejected') {
      return NextResponse.json({
        error: created.error,
        code: created.code,
        ...(created.blockers
          ? { blockers: created.blockers.map((blocker) => ({ kind: blocker.kind, message: describeBlocker(blocker) })) }
          : {}),
      }, { status: created.status });
    }

    return NextResponse.json({
      id: created.id,
      invoice_number: created.invoiceNumber,
      amount: created.amountCents,
      message: 'Invoice created successfully',
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.billing.error', error: error });
    return NextResponse.json({ error: 'Failed to create billing record' }, { status: 500 });
  }
}
