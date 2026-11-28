import { NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { db } from '@/db/client';
import { clients, creditReports, deletionCharges, invoiceLineItems, invoicePayments, invoices } from '@/db/schema';
import { auth } from '@/lib/auth';
import { logServerEvent } from '@/lib/server-logger';
import {
  toPortalInvoice,
  type PortalChargeSource,
  type PortalInvoice,
  type PortalLineSource,
  type PortalReportSource,
} from '@/lib/portal-invoices';

async function getAuthenticatedUser() {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session?.user?.id) {
    return null;
  }

  return session.user;
}

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    map.set(k, [...(map.get(k) ?? []), row]);
  }
  return map;
}

// GET - The signed-in client's issued invoices with deletion proof. Draft and void invoices are never returned.
export async function GET() {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const [client] = await db.select({ id: clients.id }).from(clients).where(eq(clients.userId, user.id)).limit(1);
    if (!client) {
      return NextResponse.json({ invoices: [] });
    }

    const invoiceRows = await db
      .select({
        id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        status: invoices.status,
        amountCents: invoices.amount,
        issuedAt: invoices.issuedAt,
        createdAt: invoices.createdAt,
      })
      .from(invoices)
      .where(and(eq(invoices.clientId, client.id), inArray(invoices.status, ['pending', 'paid', 'refunded'])))
      .orderBy(desc(invoices.issuedAt), desc(invoices.createdAt));

    if (invoiceRows.length === 0) {
      return NextResponse.json({ invoices: [] });
    }
    const invoiceIds = invoiceRows.map((row) => row.id);

    const lineRows = await db
      .select({
        invoiceId: invoiceLineItems.invoiceId,
        kind: invoiceLineItems.kind,
        description: invoiceLineItems.description,
        amountCents: invoiceLineItems.amountCents,
        deletionChargeId: invoiceLineItems.deletionChargeId,
      })
      .from(invoiceLineItems)
      .where(inArray(invoiceLineItems.invoiceId, invoiceIds))
      .orderBy(asc(invoiceLineItems.createdAt));

    const paymentRows = await db
      .select({ invoiceId: invoicePayments.invoiceId, kind: invoicePayments.kind, amountCents: invoicePayments.amountCents, receivedAt: invoicePayments.receivedAt })
      .from(invoicePayments)
      .where(inArray(invoicePayments.invoiceId, invoiceIds));

    const chargeIds = [...new Set(lineRows.map((line) => line.deletionChargeId).filter((id): id is string => id !== null))];
    const chargeRows: Array<PortalChargeSource> = chargeIds.length === 0 ? [] : await db
      .select({
        id: deletionCharges.id,
        status: deletionCharges.status,
        proofKind: deletionCharges.proofKind,
        baselineReportId: deletionCharges.baselineReportId,
        proofReportId: deletionCharges.proofReportId,
        proofDocumentName: deletionCharges.proofDocumentName,
        accountNumberMasked: deletionCharges.accountNumberMasked,
        reinsertionFlaggedAt: deletionCharges.reinsertionFlaggedAt,
      })
      .from(deletionCharges)
      .where(and(eq(deletionCharges.clientId, client.id), inArray(deletionCharges.id, chargeIds)));

    const reportIds = [...new Set(chargeRows.flatMap((charge) => [charge.baselineReportId, charge.proofReportId]).filter((id): id is string => id !== null))];
    const reportRows: PortalReportSource[] = reportIds.length === 0 ? [] : await db
      .select({
        id: creditReports.id,
        reportDate: creditReports.reportDate,
        uploadedAt: creditReports.uploadedAt,
        parseStatus: creditReports.parseStatus,
        parserReviewStatus: creditReports.parserReviewStatus,
      })
      .from(creditReports)
      .where(and(eq(creditReports.clientId, client.id), inArray(creditReports.id, reportIds)));

    const linesByInvoice = groupBy(lineRows, (line) => line.invoiceId);
    const paymentsByInvoice = groupBy(paymentRows, (payment) => payment.invoiceId);

    const result: PortalInvoice[] = [];
    for (const row of invoiceRows) {
      const lines: PortalLineSource[] = linesByInvoice.get(row.id) ?? [];
      const portal = toPortalInvoice(
        {
          id: row.id,
          invoiceNumber: row.invoiceNumber,
          status: row.status ?? 'draft',
          amountCents: row.amountCents,
          issuedAt: row.issuedAt,
          createdAt: row.createdAt ?? new Date(0),
          payments: paymentsByInvoice.get(row.id) ?? [],
        },
        lines,
        chargeRows,
        reportRows,
      );
      if (portal) result.push(portal);
    }

    return NextResponse.json({ invoices: result });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.invoices.error', error });
    return NextResponse.json({ error: 'Failed to load invoices' }, { status: 500 });
  }
}
