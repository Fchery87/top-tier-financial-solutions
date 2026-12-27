import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { clientSecondaryBureauFreezes, clients } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { noEncryptedInput, readJsonBody, validationErrorResponse } from '@/lib/request-validation';
import { logServerEvent } from '@/lib/server-logger';
import { SECONDARY_BUREAU_IDS } from '@/lib/typed-dispute-items';
import { encryptUserText, readOptionalText, UnreadableEncryptedInputError } from '@/lib/db-encryption';

const bureauSchema = z.enum(SECONDARY_BUREAU_IDS);
const freezeSchema = z.object({
  bureau: bureauSchema,
  freeze_status: z.enum(['not_requested', 'requested', 'active', 'lifted', 'declined']).optional(),
  opt_out_requested: z.boolean().optional(),
  notes: noEncryptedInput(z.string().trim().max(2000).nullable().optional()),
  /** `updated_at` of the row the change was made on; null when there was no row. */
  expected_updated_at: z.string().max(40).nullable().optional(),
}).strict();

const staleVersion = () => NextResponse.json(
  { error: 'Someone else saved this agency first. Your change was not saved.', code: 'STALE_VERSION' },
  { status: 409 },
);

function serialize(row: typeof clientSecondaryBureauFreezes.$inferSelect) {
  const notes = readOptionalText(row.notes);
  return {
    id: row.id,
    client_id: row.clientId,
    bureau: row.bureau,
    freeze_status: row.freezeStatus,
    opt_out_requested: row.optOutRequested,
    requested_at: row.requestedAt?.toISOString() ?? null,
    confirmed_at: row.confirmedAt?.toISOString() ?? null,
    notes: notes.value,
    notes_unreadable: notes.unreadable,
    created_at: row.createdAt?.toISOString() ?? null,
    updated_at: row.updatedAt?.toISOString() ?? null,
  };
}

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const adminUser = await requireCapability('disputes:read');
  if (!adminUser) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const { id: clientId } = await params;
  try {
    const [client] = await db.select({ id: clients.id }).from(clients).where(eq(clients.id, clientId)).limit(1);
    if (!client) return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    const rows = await db.select().from(clientSecondaryBureauFreezes)
      .where(eq(clientSecondaryBureauFreezes.clientId, clientId));
    return NextResponse.json({ freezes: rows.map(serialize) });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'workspace.secondary_bureau_freezes.read_failed', actorUserId: adminUser.id, resourceId: clientId, error });
    return NextResponse.json({ error: 'Failed to fetch secondary-bureau freeze settings' }, { status: 500 });
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const { id: clientId } = await params;
  try {
    const parsed = await readJsonBody(request, freezeSchema);
    if (parsed.kind !== 'valid') return validationErrorResponse(parsed);
    const body = parsed.data;
    const [client] = await db.select({ id: clients.id }).from(clients).where(eq(clients.id, clientId)).limit(1);
    if (!client) return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    const now = new Date();
    const [existing] = await db.select().from(clientSecondaryBureauFreezes)
      .where(and(eq(clientSecondaryBureauFreezes.clientId, clientId), eq(clientSecondaryBureauFreezes.bureau, body.bureau)))
      .limit(1);
    const expected = body.expected_updated_at;
    if (expected !== undefined && (existing?.updatedAt?.toISOString() ?? null) !== expected) return staleVersion();
    // An opt-out is not a freeze: it never changes the freeze status.
    const status = body.freeze_status ?? existing?.freezeStatus ?? 'not_requested';
    const optOutRequested = body.opt_out_requested ?? existing?.optOutRequested ?? false;
    // One date is kept for both requests. It is the freeze's, or the opt-out's while no freeze was ever asked for; it is
    // cleared rather than shown as the other one's.
    const before = existing?.freezeStatus ?? 'not_requested';
    const recorded = existing?.requestedAt ?? null;
    const optOutDate = !optOutRequested ? null : existing?.optOutRequested ? (before === 'not_requested' ? recorded : null) : now;
    const requestedAt = body.freeze_status === undefined && body.opt_out_requested === undefined ? recorded
      : status === 'not_requested' ? optOutDate
        // Asked for again after it was lifted, declined or never asked for: a new request with a new date.
        : status === 'requested' ? (before === 'requested' || before === 'active' ? recorded ?? now : now)
          // A freeze that moves on to active, lifted or declined keeps the date it was requested.
          : before === 'not_requested' ? null : recorded;
    const confirmedAt = body.freeze_status !== undefined
      ? (status === 'active' ? existing?.confirmedAt ?? now : null)
      : existing?.confirmedAt ?? null;
    const [row] = await db.insert(clientSecondaryBureauFreezes).values({
      id: randomUUID(),
      clientId,
      bureau: body.bureau,
      freezeStatus: status,
      optOutRequested,
      requestedAt,
      confirmedAt,
      notes: encryptUserText(body.notes ?? null),
      createdAt: now,
      updatedAt: now,
    }).onConflictDoUpdate({
      target: [clientSecondaryBureauFreezes.clientId, clientSecondaryBureauFreezes.bureau],
      // A save that lands between the read above and this write makes the change stale too.
      ...(expected !== undefined
        ? { setWhere: existing?.updatedAt ? eq(clientSecondaryBureauFreezes.updatedAt, existing.updatedAt) : sql`false` }
        : {}),
      // Only the fields the request provided: an omitted field keeps its stored value.
      set: {
        updatedAt: now,
        ...(body.freeze_status !== undefined ? { freezeStatus: status, confirmedAt } : {}),
        ...(body.freeze_status !== undefined || body.opt_out_requested !== undefined ? { requestedAt } : {}),
        ...(body.opt_out_requested !== undefined ? { optOutRequested } : {}),
        ...(body.notes !== undefined ? { notes: encryptUserText(body.notes) } : {}),
      },
    }).returning();
    if (!row) return staleVersion();
    return NextResponse.json({ freeze: serialize(row) }, { status: 201 });
  } catch (error) {
    if (error instanceof UnreadableEncryptedInputError) {
      return NextResponse.json({ error: 'Invalid notes value' }, { status: 400 });
    }
    logServerEvent({ level: 'error', event: 'workspace.secondary_bureau_freezes.write_failed', actorUserId: adminUser.id, resourceId: clientId, error });
    return NextResponse.json({ error: 'Failed to save secondary-bureau freeze settings' }, { status: 500 });
  }
}
