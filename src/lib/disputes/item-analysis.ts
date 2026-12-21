import { analyzeNegativeItems, type AnalyzeItemParams, type ItemAnalysisResult } from '@/lib/ai-letter-generator';
import { loadClientResidenceState } from '@/lib/letter-consumer-identity';
import { loadEffectiveNegativeItemsWithAccounts } from '@/lib/report-view/effective-items';

type EffectiveItemWithAccount = Awaited<ReturnType<typeof loadEffectiveNegativeItemsWithAccounts>>[number];

function bureauGrid(raw: string | null | undefined, bureau: string | null): Record<string, string> | null {
  if (!raw) return null;
  try {
    const grid = (JSON.parse(raw) as Record<string, unknown>)[bureau || ''];
    return grid && typeof grid === 'object' && !Array.isArray(grid) ? grid as Record<string, string> : null;
  } catch {
    return null;
  }
}

/**
 * The analyzer's input for one negative item, from its Effective Values (staff corrections applied) and its linked
 * account. The one mapping every analysis path uses, so the medical-debt rules and the FCRA clock see the same facts.
 * Counsel review of a state rule is read from the rule itself (`isStateRuleCounselReviewed`), never passed in.
 */
export function toAnalysisInput(item: EffectiveItemWithAccount, clientState: string | null): AnalyzeItemParams {
  return {
    clientState,
    id: item.id,
    creditorName: item.creditorName,
    originalCreditor: item.originalCreditor,
    itemType: item.itemType,
    amount: item.amount,
    dateReported: item.dateReported?.toISOString() || null,
    dateOfFirstDelinquency: item.dateOfFirstDelinquency?.toISOString() || null,
    bureauStatedRemovalDate: item.bureauStatedRemovalDate?.toISOString() || null,
    dateOfLastActivity: item.dateOfLastActivity?.toISOString() || null,
    bureau: item.bureau,
    riskSeverity: item.riskSeverity,
    accountStatus: item.account?.accountStatus ?? null,
    accountType: item.account?.accountType ?? null,
    currentBalance: item.account?.balance ?? null,
    creditLimit: item.account?.creditLimit ?? null,
    highCredit: item.account?.highCredit ?? null,
    pastDueAmount: item.account?.pastDueAmount ?? null,
    paymentStatus: item.account?.paymentStatus ?? null,
    paymentHistoryGrid: bureauGrid(item.account?.paymentHistoryGrid, item.bureau),
    dateOpened: item.account?.dateOpened?.toISOString() || null,
    remarks: item.account?.remarks ?? null,
    monthlyPayment: item.account?.monthlyPayment ?? null,
    dateOfLastPayment: item.account?.dateOfLastPayment?.toISOString() || null,
  };
}

/**
 * The analysis a letter to one bureau may cite, decided here from the database: only this client's items, only those
 * reported on that bureau, plus legacy items stored as 'combined', which belong to every bureau letter (another
 * bureau's findings never reach this letter), read from Effective Values. The
 * wizard's own analysis is never trusted for a letter.
 */
export async function analyzeItemsForBureau(input: {
  clientId: string;
  itemIds: string[];
  bureau: string;
  round: number;
}): Promise<ItemAnalysisResult[]> {
  const ids = [...new Set(input.itemIds)];
  if (ids.length === 0) return [];
  const bureau = input.bureau.trim().toLowerCase();
  const items = (await loadEffectiveNegativeItemsWithAccounts({ ids }))
    .filter(item => item.clientId === input.clientId && ['combined', bureau].includes((item.bureau ?? '').toLowerCase()));
  if (items.length === 0) return [];
  const clientState = await loadClientResidenceState(input.clientId);
  return analyzeNegativeItems(items.map(item => toAnalysisInput(item, clientState)), input.round);
}
