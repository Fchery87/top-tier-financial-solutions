import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { clients, emailSendLog, tasks } from '@/db/schema';
import { and, eq, gte, inArray, isNull } from 'drizzle-orm';
import { triggerAutomation } from '@/lib/email-service';
import { logServerEvent } from '@/lib/server-logger';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';
import { decryptClientName } from '@/lib/client-display-identity';

/** Weekly cron: a client already nudged within this window is skipped, so a retry or overlapping run never double-emails. */
const NUDGE_COOLDOWN_DAYS = 6;

export const maxDuration = 60;

export async function POST(request: NextRequest) {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const taskRows = await db
      .select({
        clientId: tasks.clientId,
        status: tasks.status,
        visibleToClient: tasks.visibleToClient,
        isBlocking: tasks.isBlocking,
        createdAt: tasks.createdAt,
        dueDate: tasks.dueDate,
        title: tasks.title,
      })
      .from(tasks);

    const blockingByClient = new Map<string, typeof taskRows>();

    for (const row of taskRows) {
      if (!row.clientId) continue;
      if (!row.visibleToClient || !row.isBlocking || row.status === 'done') continue;

      const existing = blockingByClient.get(row.clientId) || [];
      existing.push(row);
      blockingByClient.set(row.clientId, existing);
    }

    if (blockingByClient.size === 0) {
      return NextResponse.json({ success: true, nudged_clients: 0 });
    }

    const clientIds = Array.from(blockingByClient.keys());

    const clientRows = await db
      .select({
        id: clients.id,
        firstName: clients.firstName,
        lastName: clients.lastName,
        email: clients.email,
      })
      .from(clients)
      .where(and(inArray(clients.id, clientIds), isNull(clients.archivedAt)));

    const clientById = new Map<string, (typeof clientRows)[number]>();
    for (const c of clientRows) {
      clientById.set(c.id, c);
    }

    const now = new Date();
    let nudged = 0;

    // Idempotent per client per period: skip anyone with a sent progress-report email in the cooldown window.
    const recentlyNudged = new Set(
      (await db
        .select({ clientId: emailSendLog.clientId })
        .from(emailSendLog)
        .where(and(
          inArray(emailSendLog.clientId, clientIds),
          eq(emailSendLog.triggerType, 'progress_report'),
          eq(emailSendLog.status, 'sent'),
          gte(emailSendLog.sentAt, new Date(now.getTime() - NUDGE_COOLDOWN_DAYS * 24 * 60 * 60 * 1000)),
        )))
        .map((row) => row.clientId),
    );

    for (const [clientId, clientTasks] of blockingByClient.entries()) {
      const client = clientById.get(clientId);
      if (!client || recentlyNudged.has(clientId)) continue;

      let waitingSince: Date | null = null;
      for (const task of clientTasks) {
        const candidate = task.dueDate || task.createdAt;
        if (!candidate) continue;
        if (!waitingSince || candidate < waitingSince) {
          waitingSince = candidate;
        }
      }

      if (!waitingSince) continue;

      const waitingDays = Math.floor(
        (now.getTime() - waitingSince.getTime()) / (1000 * 60 * 60 * 24),
      );

      // Only nudge clients who have been blocking progress for 7+ days
      if (waitingDays < 7) continue;

      try {
        await triggerAutomation(
          'progress_report',
          clientId,
          {
            client_name: decryptClientName(client.firstName, client.lastName).fullName,
            client_first_name: decryptClientName(client.firstName, client.lastName).firstName,
            client_email: client.email,
            blocking_task_count: clientTasks.length,
            primary_task_title: clientTasks[0]?.title || '',
            waiting_days: waitingDays,
            trigger_reason: 'auto_waiting_on_client',
            waiting_since: waitingSince.toISOString(),
            kind: 'client_stalled_nudge_auto',
          },
        );
        nudged += 1;
      } catch (emailError) {
        logServerEvent({ level: 'error', event: 'server.app.api.cron.nudge.stalled.clients.error', error: emailError });
      }
    }

    return NextResponse.json({ success: true, nudged_clients: nudged });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.cron.nudge.stalled.clients.error', error: error });
    return NextResponse.json(
      { error: 'Failed to run stalled client check' },
      { status: 500 },
    );
  }
}

/** Vercel Cron calls with GET; the same CRON_SECRET guard applies. */
export const GET = POST;
