import { NextRequest, NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db/client';
import { clients, invoices, serviceEngagements } from '@/db/schema';
import { getPortalSessionUser } from '@/lib/portal-session';
import { sensitiveLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';
import {
  createBankAuthorization,
  listMaskedAuthorizations,
  revokeBankAuthorization,
} from '@/lib/payments/authorization-store';
import { AUTHORIZATION_VERSION, buildAuthorizationText } from '@/lib/payments/authorization-text';
import { getPaymentsConfig } from '@/lib/payments/config';
import { holdExpiresAt } from '@/lib/payments/hold';
import { logServerEvent } from '@/lib/server-logger';
import { uniqueViolationConstraint } from '@/lib/unique-violation';

async function signedInClientId(): Promise<string | null> {
  const user = await getPortalSessionUser();
  if (!user) return null;
  const [client] = await db.select({ id: clients.id }).from(clients).where(eq(clients.userId, user.id)).limit(1);
  return client?.id ?? null;
}

function requestMeta(requestHeaders: Headers) {
  const forwarded = requestHeaders.get('x-forwarded-for');
  return { ipAddress: forwarded ? forwarded.split(',')[0].trim() : null, userAgent: requestHeaders.get('user-agent') };
}

const createSchema = z.object({
  engagementId: z.string().min(1),
  routingNumber: z.string().trim(),
  accountNumber: z.string().trim(),
  accountNumberConfirm: z.string().trim(),
  accountType: z.enum(['checking', 'savings']),
  signerName: z.string().trim().min(2).max(120),
  agree: z.literal(true),
  authorizationVersion: z.string().min(1),
}).refine((value) => value.accountNumber === value.accountNumberConfirm, { message: 'Account numbers do not match', path: ['accountNumberConfirm'] });

export async function GET() {
  const clientId = await signedInClientId();
  if (!clientId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const config = await getPaymentsConfig();
  const engagementRows = await db
    .select({ id: serviceEngagements.id, serviceType: serviceEngagements.serviceType })
    .from(serviceEngagements)
    .where(and(eq(serviceEngagements.clientId, clientId), eq(serviceEngagements.status, 'active')));
  const authorizations = await listMaskedAuthorizations(clientId);

  // Upcoming charges are shown only when there is an active authorization to charge.
  const hasActive = authorizations.some((authorization) => authorization.status === 'active');
  const pending = hasActive
    ? await db
        .select({ invoiceNumber: invoices.invoiceNumber, amountCents: invoices.amount, issuedAt: invoices.issuedAt })
        .from(invoices)
        .where(and(eq(invoices.clientId, clientId), inArray(invoices.status, ['pending'])))
    : [];

  return NextResponse.json({
    enabled: config.enabled && config.payeeName.length > 0,
    version: AUTHORIZATION_VERSION,
    text: buildAuthorizationText({ payeeName: config.payeeName || 'the firm', holdDays: config.holdDays }),
    holdDays: config.holdDays,
    engagements: engagementRows,
    authorizations,
    upcoming: pending
      .filter((row) => row.issuedAt)
      .map((row) => ({
        invoiceNumber: row.invoiceNumber,
        amountCents: row.amountCents,
        earliestCollectionDate: holdExpiresAt(row.issuedAt!, config.holdDays).toISOString().slice(0, 10),
      })),
  });
}

async function postHandler(request: NextRequest) {
  const clientId = await signedInClientId();
  if (!clientId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Check the form and try again' }, { status: 400 });
  }

  const meta = requestMeta(await headers());
  let outcome: Awaited<ReturnType<typeof createBankAuthorization>>;
  try {
    outcome = await createBankAuthorization({
      clientId,
      engagementId: parsed.data.engagementId,
      routingNumber: parsed.data.routingNumber,
      accountNumber: parsed.data.accountNumber,
      accountType: parsed.data.accountType,
      signerName: parsed.data.signerName,
      authorizationVersion: parsed.data.authorizationVersion,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      now: new Date(),
    });
  } catch (error) {
    // Never log or return the raw error: database errors echo the INSERT parameters (bank details).
    if (uniqueViolationConstraint(error) === 'bank_authorizations_one_active_per_engagement') {
      return NextResponse.json({ error: 'Your authorization was just saved. Reload the page to see it.' }, { status: 409 });
    }
    logServerEvent({ level: 'error', event: 'portal.bank_authorization.create_failed', route: '/api/portal/bank-authorization', method: 'POST', status: 500 });
    return NextResponse.json({ error: 'Could not save your bank details. Try again.' }, { status: 500 });
  }

  if (outcome.result === 'rejected') return NextResponse.json({ code: outcome.code, error: outcome.reason }, { status: 400 });
  return NextResponse.json({ authorization_id: outcome.authorizationId, last4: outcome.last4 }, { status: 201 });
}

async function deleteHandler(request: NextRequest) {
  const clientId = await signedInClientId();
  if (!clientId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const parsed = z.object({ authorizationId: z.string().min(1) }).safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'authorizationId is required' }, { status: 400 });

  const meta = requestMeta(await headers());
  const outcome = await revokeBankAuthorization({
    authorizationId: parsed.data.authorizationId,
    clientId,
    by: 'client',
    reason: 'Revoked by the client in the portal',
    actorUserId: null,
    ipAddress: meta.ipAddress,
    now: new Date(),
  });
  if (outcome.result === 'not_active') return NextResponse.json({ error: 'That authorization is not active' }, { status: 409 });
  return NextResponse.json({ revoked: true });
}

// Bank details are sensitive: both writes share the sensitive rate limit.
export const POST = rateLimited(sensitiveLimiter)(postHandler);
export const DELETE = rateLimited(sensitiveLimiter)(deleteHandler);
