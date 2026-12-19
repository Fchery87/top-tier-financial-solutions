import { createHash } from 'crypto';
import { and, eq, isNotNull, ne, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports } from '@/db/schema';

export function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * The client's other report with this file hash that still counts: not failed and not rejected,
 * the same predicate as the partial unique index. Excludes `exceptReportId` (a report being re-parsed).
 */
export async function findLiveDuplicate(clientId: string, fileHash: string, exceptReportId?: string): Promise<{ id: string } | null> {
  const [row] = await db
    .select({ id: creditReports.id })
    .from(creditReports)
    .where(and(
      eq(creditReports.clientId, clientId),
      eq(creditReports.fileHash, fileHash),
      isNotNull(creditReports.fileHash),
      sql`${creditReports.parseStatus} is distinct from 'failed'`,
      sql`${creditReports.parserReviewStatus} is distinct from 'rejected'`,
      exceptReportId ? ne(creditReports.id, exceptReportId) : undefined,
    ))
    .limit(1);
  return row ?? null;
}
