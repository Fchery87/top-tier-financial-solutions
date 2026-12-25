import { sql } from 'drizzle-orm';
import type { db } from '@/db/client';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Serialises everything that changes, or relies on, one client's dispute history: sending a dispute, marking one ready
 * and recording a response. A letter's history answers are checked against every dispute of the client, across
 * engagements, so an engagement or dispute lock alone lets two transactions both check the same old history.
 *
 * Lock order: credit report, then this, then the engagement, then the dispute. Taking it after either of the last two
 * can deadlock. It is released when the transaction ends.
 */
export async function lockClientDisputeHistory(tx: Pick<Tx, 'execute'>, clientId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`dispute-history:${clientId}`}, 0))`);
}
