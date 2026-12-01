import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { clients, creditScoreHistory } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { recordAdminActivity } from '@/lib/admin-activity';
import { averageOf, manualRecordedAt, manualScoreSchema } from '@/lib/manual-scores';
import { logServerEvent } from '@/lib/server-logger';

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, context: RouteContext) {
  const adminUser = await requireCapability('clients:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }
  const { id } = await context.params;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const parsed = manualScoreSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues.map((issue) => issue.message).join('. '), code: 'INVALID_SCORE_ENTRY' }, { status: 400 });
  }
  const input = parsed.data;

  try {
    const [client] = await db.select({ id: clients.id }).from(clients).where(eq(clients.id, id)).limit(1);
    if (!client) return NextResponse.json({ error: 'Client not found' }, { status: 404 });

    const entryId = randomUUID();
    await db.insert(creditScoreHistory).values({
      id: entryId,
      clientId: id,
      creditReportId: null,
      scoreTransunion: input.transunion ?? null,
      scoreExperian: input.experian ?? null,
      scoreEquifax: input.equifax ?? null,
      averageScore: averageOf([input.transunion, input.experian, input.equifax]),
      source: 'manual_entry',
      notes: `${input.sourceLabel}${input.note ? ` — ${input.note}` : ''}`,
      recordedAt: manualRecordedAt(input.recordedOn),
    });
    // The table has no "entered by" column, so the actor is recorded in the admin activity log.
    // Best effort: the row is saved, so a log failure must not turn this into a 500 (a retry would duplicate it).
    try {
      await recordAdminActivity(db, {
        actorUserId: adminUser.id,
        action: 'manual_score.created',
        subjectType: 'client_record',
        subjectId: id,
        metadata: { entryId },
      });
    } catch (error) {
      logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.scores.activity.error', error });
    }
    return NextResponse.json({ id: entryId }, { status: 201 });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.scores.create.error', error });
    return NextResponse.json({ error: 'Failed to save score entry' }, { status: 500 });
  }
}
