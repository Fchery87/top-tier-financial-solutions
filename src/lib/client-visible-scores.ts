import { isNull, ne, or } from 'drizzle-orm';
import { creditScoreHistory } from '@/db/schema';

/**
 * Manual entries are staff working notes and never reach clients, billing or audit-release logic.
 * Every client-facing read of credit_score_history must include this condition (null sources are legacy imports).
 */
export function excludeManualScores() {
  return or(isNull(creditScoreHistory.source), ne(creditScoreHistory.source, 'manual_entry'))!;
}
