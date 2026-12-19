import { and, desc, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { clientAgreements } from '@/db/schema';
import { effectiveCancellationDeadline, formatCancellationDeadline } from './business-days';
import { cancellationWindow } from './cancellation-window';

export type OpenCancellation = {
  id: string;
  signed_at: string | null;
  /** The effective deadline (later of the stored and the recomputed one), ISO. */
  cancellation_deadline: string;
  /** The same deadline with time and zone, ready to show. */
  cancellation_deadline_label: string;
};

/**
 * The client's newest signed agreement that is still inside its Cancellation Window, whatever newer agreements
 * exist. A newer pending agreement never hides the right to cancel an earlier signed one.
 */
export async function findOpenCancellation(clientId: string, now: Date): Promise<OpenCancellation | null> {
  const signed = await db
    .select({
      id: clientAgreements.id,
      status: clientAgreements.status,
      signedAt: clientAgreements.signedAt,
      cancellationDeadline: clientAgreements.cancellationDeadline,
    })
    .from(clientAgreements)
    .where(and(eq(clientAgreements.clientId, clientId), eq(clientAgreements.status, 'signed')))
    .orderBy(desc(clientAgreements.createdAt))
    .limit(20);
  for (const row of signed) {
    if (cancellationWindow(row, now) !== 'open') continue;
    const deadline = effectiveCancellationDeadline(row);
    if (!deadline) continue;
    return {
      id: row.id,
      signed_at: row.signedAt?.toISOString() ?? null,
      cancellation_deadline: deadline.toISOString(),
      cancellation_deadline_label: formatCancellationDeadline(deadline),
    };
  }
  return null;
}
