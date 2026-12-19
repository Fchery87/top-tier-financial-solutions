import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports } from '@/db/schema';
import { findLiveDuplicate } from '@/lib/credit-report-duplicates';

/** Advisory check only: the live-hash index arbitrates concurrent claims. */
export async function hasLiveReparseDuplicate(id: string) {
  const [report] = await db.select({ clientId: creditReports.clientId, fileHash: creditReports.fileHash })
    .from(creditReports).where(eq(creditReports.id, id)).limit(1);
  return !!report?.fileHash && !!await findLiveDuplicate(report.clientId, report.fileHash, id);
}
