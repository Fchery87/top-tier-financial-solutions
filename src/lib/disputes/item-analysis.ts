import { analyzeNegativeItems, type AnalyzeItemParams, type ItemAnalysisResult } from '@/lib/ai-letter-generator';
import { loadClientResidenceState } from '@/lib/letter-consumer-identity';
import { loadEffectiveCreditAccountsByTradelineKey, loadEffectiveNegativeItemsWithAccounts, type EffectiveCreditAccount } from '@/lib/report-view/effective-items';

type EffectiveItemWithAccount = Awaited<ReturnType<typeof loadEffectiveNegativeItemsWithAccounts>>[number];

/**
 * The payment grid for one bureau. A legacy item stored as 'combined' has no grid of its own, so it reads the letter's
 * bureau, or the first bureau that has one when no bureau is given.
 */
export function bureauGrid(raw: string | null | undefined, bureau: string | null, letterBureau?: string | null): Record<string, string> | null {
  if (!raw) return null;
  try {
    const grids = JSON.parse(raw) as Record<string, unknown>;
    const isGrid = (value: unknown): value is Record<string, string> => !!value && typeof value === 'object' && !Array.isArray(value);
    const key = (bureau || '').toLowerCase();
    if (key !== 'combined') return isGrid(grids[bureau || '']) ? grids[bureau || ''] as Record<string, string> : null;
    const wanted = letterBureau?.trim().toLowerCase();
    if (wanted && isGrid(grids[wanted])) return grids[wanted] as Record<string, string>;
    if (wanted) return null;
    return Object.values(grids).find(isGrid) ?? null;
  } catch {
    return null;
  }
}

/**
 * The analyzer's input for one negative item, from its Effective Values (staff corrections applied) and its linked
 * account. The one mapping every analysis path uses, so the medical-debt rules and the FCRA clock see the same facts.
 * Counsel review of a state rule is read from the rule itself (`isStateRuleCounselReviewed`), never passed in.
 */
export function toAnalysisInput(item: EffectiveItemWithAccount, clientState: string | null, letterBureau?: string | null): AnalyzeItemParams {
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
    paymentHistoryGrid: bureauGrid(item.account?.paymentHistoryGrid, item.bureau, letterBureau),
    dateOpened: item.account?.dateOpened?.toISOString() || null,
    remarks: item.account?.remarks ?? null,
    monthlyPayment: item.account?.monthlyPayment ?? null,
    dateOfLastPayment: item.account?.dateOfLastPayment?.toISOString() || null,
  };
}

const PRESENCE_FLAGS = { transunion: 'onTransunion', experian: 'onExperian', equifax: 'onEquifax' } as const;
const PRESENCE_FIELDS = ['on_transunion', 'on_experian', 'on_equifax'];

/**
 * Whether the item is reported on this bureau, from its effective per-bureau presence (staff corrections applied). A
 * report's own bureau of 'combined' only says the report was combined, not which bureaus report the item. Only when
 * presence is genuinely unknown (no flag set and no staff correction to one) does the legacy bureau column decide, where
 * 'combined' counts for every bureau. An explicit staff correction is never overridden.
 */
export function itemIsOnBureau(item: Pick<EffectiveItemWithAccount, 'bureau' | 'onTransunion' | 'onExperian' | 'onEquifax' | 'correctedFields'>, bureau: string): boolean {
  const flag = PRESENCE_FLAGS[bureau as keyof typeof PRESENCE_FLAGS];
  const presenceKnown = flag !== undefined
    && (item.onTransunion === true || item.onExperian === true || item.onEquifax === true
      || item.correctedFields.some(field => PRESENCE_FIELDS.includes(field)));
  if (presenceKnown) return item[flag] === true;
  return ['combined', bureau].includes((item.bureau ?? '').toLowerCase());
}

/**
 * The linked account as the requested bureau reports it. A combined item can link to another bureau's row of the same
 * tradeline; the account fields must come from this bureau's own row (its sibling), or from none.
 */
function accountForBureau(account: EffectiveCreditAccount | null, bureau: string, siblings: EffectiveCreditAccount[]): EffectiveCreditAccount | null {
  if (!account) return null;
  const own = (account.bureau ?? '').toLowerCase();
  if (own === bureau) return account;
  const sibling = account.tradelineKey
    ? siblings.find(row => row.tradelineKey === account.tradelineKey && (row.bureau ?? '').toLowerCase() === bureau) ?? null
    : null;
  // A legacy row with no bureau may belong to any bureau: prefer this bureau's own row, and keep it only when none exists.
  if (!own) return sibling ?? account;
  return sibling;
}

/**
 * The analysis a letter to one bureau may cite, decided here from the database: only this client's items that are
 * reported on that bureau (`itemIsOnBureau`; another bureau's findings never reach this letter), with the account fields
 * of that bureau's own row, read from Effective Values. The wizard's own analysis is never trusted for a letter.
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
    .filter(item => item.clientId === input.clientId && itemIsOnBureau(item, bureau));
  if (items.length === 0) return [];
  const clientState = await loadClientResidenceState(input.clientId);
  const keys = items.flatMap(item => item.account?.tradelineKey && (item.account.bureau ?? '').toLowerCase() !== bureau ? [item.account.tradelineKey] : []);
  const siblings = keys.length > 0 ? await loadEffectiveCreditAccountsByTradelineKey(input.clientId, keys) : [];
  return analyzeNegativeItems(items.map(item => toAnalysisInput({ ...item, account: accountForBureau(item.account, bureau, siblings) }, clientState, bureau)), input.round);
}
