import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { clients } from '@/db/schema';

export const CLIENT_ARCHIVED_CODE = 'CLIENT_ARCHIVED';
export const CLIENT_ARCHIVED_MESSAGE = 'This client is archived. Restore the client before starting new billing or letter work.';

type Executor = Pick<typeof db, 'select'>;

/**
 * Archived-client policy (ticket 07): an archived client gets no new billing or letter work, no cron email and no
 * portal access, but staff can still read its history. Restoring clears `archived_at`, which reverses all of it.
 * A missing client is not "archived": callers keep their own 404.
 */
export async function isClientArchived(clientId: string, executor: Executor = db): Promise<boolean> {
  const [row] = await executor
    .select({ archivedAt: clients.archivedAt })
    .from(clients)
    .where(eq(clients.id, clientId))
    .limit(1);
  return Boolean(row?.archivedAt);
}

/** 409 `CLIENT_ARCHIVED` when the client is archived, otherwise null. Route handlers return it as is. */
export async function clientArchivedResponse(clientId: string | null | undefined): Promise<NextResponse | null> {
  if (!clientId || !(await isClientArchived(clientId))) return null;
  return NextResponse.json({ error: CLIENT_ARCHIVED_MESSAGE, code: CLIENT_ARCHIVED_CODE }, { status: 409 });
}
