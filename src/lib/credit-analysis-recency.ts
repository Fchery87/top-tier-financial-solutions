import { sql } from 'drizzle-orm';
import { creditAnalyses } from '@/db/schema';

/**
 * When an analysis was last produced. A re-parse updates the report's one analysis row in place (createdAt stays),
 * so "latest analysis" readers order by this, with createdAt as the fallback for rows that have no updated_at.
 */
export const analysisRecency = sql`coalesce(${creditAnalyses.updatedAt}, ${creditAnalyses.createdAt})`;
