import type { ItemAnalysisResult } from '@/lib/ai-letter-generator';

/** Account or payment status words that mark an account as derogatory on its own. */
const DEROGATORY_STATUS = /collection|charge[\s_-]?off|charged[\s_-]?off|past[\s_-]?due|delinquen|repossess|foreclos|judgment|bankruptcy|settled|default|write[\s_-]?off|\b(30|60|90|120|150|180)\b/i;
const DEROGATORY_ITEM_TYPES = new Set(['collection', 'charge_off', 'repossession', 'foreclosure', 'judgment', 'bankruptcy', 'tax_lien', 'public_record']);

/**
 * Whether auto-select may recommend an item. Only an objective reason counts: a specific inconsistency found in its
 * data, a reason code other than the bare `verification_required` every item type carries, or a derogatory status.
 * The fallback verification request is available to staff by hand but is never a reason to pick an item.
 */
export function isGenuinelyDisputable(
  analysis: Pick<ItemAnalysisResult, 'metro2Violations' | 'autoReasonCodes' | 'itemType'>,
  status: { accountStatus?: string | null; paymentStatus?: string | null },
): boolean {
  if (analysis.metro2Violations.length > 0) return true;
  if (analysis.autoReasonCodes.some(code => code !== 'verification_required')) return true;
  if (DEROGATORY_ITEM_TYPES.has(analysis.itemType.toLowerCase())) return true;
  return [status.accountStatus, status.paymentStatus].some(value => typeof value === 'string' && DEROGATORY_STATUS.test(value));
}
