import type { CorrectionField, ItemCorrection, NegativeItemType } from '@/db/schema';
import type { CrossBureauFinding } from '@/lib/cross-bureau-findings';
import type { TimelineFinding } from '@/lib/item-timeline';
import { maskAccountNumber } from '@/lib/account-mask';
import { fieldsFor, readField } from '@/lib/report-view/correction-fields';
import { applyCorrections, liveCorrections } from '@/lib/report-view/corrections';
import type { CreditAccountRow, NegativeItemRow } from '@/lib/report-view/effective-items';
import { groupAcrossBureaus, type SpecificBureau } from '@/lib/tradeline-matching';

/**
 * The side-by-side bureau grid, pure. No database imports, so client components can use
 * filterGrid and pageGrid. The loader lives in bureau-grid.ts.
 */

const BUREAUS: readonly SpecificBureau[] = ['transunion', 'experian', 'equifax'];
const DECRYPTION_FAILED_MARKER = '[decryption-failed]';
const UNREADABLE_ACCOUNT_NUMBER = 'This account number could not be read.';
const BUREAU_NAMES: Record<SpecificBureau, string> = { transunion: 'TransUnion', experian: 'Experian', equifax: 'Equifax' };
const ITEM_FLAGS: Record<SpecificBureau, 'on_transunion' | 'on_experian' | 'on_equifax'> = {
  transunion: 'on_transunion',
  experian: 'on_experian',
  equifax: 'on_equifax',
};

export type FieldValues = Partial<Record<CorrectionField, string | null>>;

export interface BureauCell {
  rowId: string;
  accountNumberMasked: string | null;
  status: string | null;
  balanceCents: number | null;
  dateOpened: string | null;
  dateOfFirstDelinquency: string | null;
  pastDueCents: number | null;
  paymentHistory: Record<string, string> | null;
  corrected: string[];
  /** Effective value of every field staff can correct on this row, serialized as readField does. */
  values: FieldValues;
}

export interface GridNegativeItem {
  id: string;
  itemType: NegativeItemType;
  bureaus: SpecificBureau[];
  disposition: 'disputable' | 'not_disputing';
  source: 'parsed' | 'manual';
  corrected: string[];
  values: FieldValues;
  /** From the deterministic analysis auto-select uses; null when it suggests nothing. */
  suggestedReasonCode: string | null;
}

export interface GridFinding { kind: string; tier: 'objective' | 'interpretive'; bureau: SpecificBureau | null; text: string }

export interface BureauGridAccount {
  key: string;
  creditorName: string;
  bureaus: Partial<Record<SpecificBureau, BureauCell>>;
  /** A row whose bureau the parser did not record. Kept so nothing disappears from the view. */
  unknownBureau: BureauCell | null;
  mismatchFields: string[];
  negativeItems: GridNegativeItem[];
  findings: GridFinding[];
  disputes: Array<{ id: string; negativeItemId: string; bureau: string; round: number; status: string; outcome: string | null }>;
  corrections: Array<{ targetKind: 'credit_account' | 'negative_item'; targetId: string; field: string; original: string | null; corrected: string | null; by: string; at: string; reason: string }>;
  inNextRound: Array<{ negativeItemId: string; bureaus: SpecificBureau[] }>;
  /** A null amount means staff have not yet chosen the item type that sets the price. */
  deletionCharges: Array<{ id: string; bureau: string; status: string; amountCents: number | null }>;
}

export interface GridSummary { negativesByBureau: Record<SpecificBureau, number>; disputed: number; deleted: number; inNextRound: number }

export interface GridFindingInput { accountIds: string[]; kind: string; tier: 'objective' | 'interpretive'; bureau: SpecificBureau | null; text: string }

export interface BureauGridInput {
  /** The report's credit_accounts rows, decrypted, as parsed (corrections are applied here). */
  accounts: CreditAccountRow[];
  /** The report's negative_items rows, decrypted, as parsed, of every disposition. */
  negativeItems: NegativeItemRow[];
  corrections: ItemCorrection[];
  disputes: Array<{ id: string; negativeItemId: string | null; bureau: string; round: number | null; status: string | null; outcome: string | null }>;
  timelineFindings: GridFindingInput[];
  crossBureauFindings: GridFindingInput[];
  nextRound: Array<{ negativeItemId: string; bureaus: SpecificBureau[] }>;
  deletionCharges: Array<{ id: string; negativeItemId: string | null; bureau: string; status: string; amountCents: number | null }>;
  suggestedReasonCodes: Record<string, string | null>;
  actorNames: Record<string, string>;
}

export interface GridFilters { negatives: boolean; differences: boolean; disputed: boolean; notDisputing: boolean; inNextRound: boolean; search: string }

export function crossBureauFindingInput(finding: CrossBureauFinding): GridFindingInput {
  const label = finding.field.replace(/_/g, ' ');
  const reported = BUREAUS
    .filter((bureau) => finding.values[bureau] !== undefined)
    .map((bureau) => `${BUREAU_NAMES[bureau]} reports ${finding.values[bureau]}`);
  return {
    accountIds: finding.accountIds,
    kind: `cross_bureau_${finding.field}`,
    tier: finding.tier,
    bureau: null,
    text: reported.length > 0 ? `The ${label} differs across bureaus: ${reported.join('; ')}.` : `The ${label} differs across bureaus.`,
  };
}

export function timelineFindingInput(finding: TimelineFinding): GridFindingInput {
  return { accountIds: finding.accountIds, kind: finding.kind, tier: finding.tier, bureau: finding.bureau, text: finding.text };
}

type Effective<T> = { row: T; corrected: CorrectionField[] };

const targetKey = (kind: 'credit_account' | 'negative_item', id: string) => `${kind}:${id}`;

function correctionsByTarget(corrections: ItemCorrection[]): Map<string, ItemCorrection[]> {
  const byTarget = new Map<string, ItemCorrection[]>();
  for (const record of liveCorrections(corrections) as ItemCorrection[]) {
    const key = targetKey(record.targetKind, record.targetId);
    byTarget.set(key, [...(byTarget.get(key) ?? []), record]);
  }
  return byTarget;
}

/**
 * Effective rows for a report: each account and negative item with its live corrections applied.
 * The loader uses it too, so the suggested reason reads the same values the grid shows.
 */
export function effectiveReportRows(input: Pick<BureauGridInput, 'accounts' | 'negativeItems' | 'corrections'>): {
  accounts: Map<string, Effective<CreditAccountRow>>;
  items: Map<string, Effective<NegativeItemRow>>;
} {
  const byTarget = correctionsByTarget(input.corrections);
  return {
    accounts: new Map(input.accounts.map((row) => [row.id, applyCorrections('credit_account', row, byTarget.get(targetKey('credit_account', row.id)) ?? [])])),
    items: new Map(input.negativeItems.map((row) => [row.id, applyCorrections('negative_item', row, byTarget.get(targetKey('negative_item', row.id)) ?? [])])),
  };
}

function fieldValues(kind: 'credit_account' | 'negative_item', row: object): FieldValues {
  const record = row as Record<string, unknown>;
  // Client data never carries more than the mask; the server-side corrections logic compares real values.
  return Object.fromEntries(fieldsFor(kind).map((field) => {
    const value = readField(kind, record, field);
    return [field, field === 'account_number' ? maskAccountNumber(value) : value];
  }));
}

const isoDate = (date: Date | null): string | null => (date && !Number.isNaN(date.getTime()) ? date.toISOString().slice(0, 10) : null);

function paymentHistoryFor(raw: string | null, bureau: string | null): Record<string, string> | null {
  if (!raw || !bureau) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, Record<string, string> | undefined> | null;
    const grid = parsed?.[bureau];
    return grid && typeof grid === 'object' ? grid : null;
  } catch {
    return null;
  }
}

function cellFor(effective: Effective<CreditAccountRow>): BureauCell {
  const row = effective.row;
  return {
    rowId: row.id,
    accountNumberMasked: row.accountNumber === DECRYPTION_FAILED_MARKER
      ? UNREADABLE_ACCOUNT_NUMBER
      : maskAccountNumber(row.accountNumber),
    status: row.accountStatus,
    balanceCents: row.balance,
    dateOpened: isoDate(row.dateOpened),
    dateOfFirstDelinquency: isoDate(row.dateOfFirstDelinquency),
    pastDueCents: row.pastDueAmount,
    paymentHistory: paymentHistoryFor(row.paymentHistoryGrid, row.bureau),
    corrected: [...effective.corrected],
    values: fieldValues('credit_account', row),
  };
}

const MISMATCH_FIELDS: Array<{ name: string; read: (cell: BureauCell) => string | number | null }> = [
  { name: 'balance', read: (cell) => cell.balanceCents },
  { name: 'status', read: (cell) => cell.status?.trim().toLowerCase() || null },
  { name: 'dateOpened', read: (cell) => cell.dateOpened },
  { name: 'pastDueAmount', read: (cell) => cell.pastDueCents },
  { name: 'dateOfFirstDelinquency', read: (cell) => cell.dateOfFirstDelinquency },
];

function mismatchFields(cells: BureauCell[]): string[] {
  return MISMATCH_FIELDS
    .filter(({ read }) => new Set(cells.map(read).filter((value) => value !== null)).size > 1)
    .map(({ name }) => name);
}

function itemBureaus(item: NegativeItemRow): SpecificBureau[] {
  return BUREAUS.filter((bureau) => readField('negative_item', item as unknown as Record<string, unknown>, ITEM_FLAGS[bureau]) === 'true');
}

interface Group { accountIds: string[]; itemIds: string[] }

/** Groups on original rows, so a correction never moves a row between accounts. */
function groupRows(input: BureauGridInput): Group[] {
  const groupOf = new Map<string, Group>();
  const groups: Group[] = [];
  for (const group of groupAcrossBureaus(input.accounts)) {
    const entry: Group = { accountIds: BUREAUS.flatMap((bureau) => { const row = group.get(bureau); return row ? [row.id] : []; }), itemIds: [] };
    for (const id of entry.accountIds) groupOf.set(id, entry);
  }
  // Input order decides row order: a group appears where its first row does.
  for (const row of input.accounts) {
    const existing = groupOf.get(row.id);
    if (existing) {
      if (!groups.includes(existing)) groups.push(existing);
      continue;
    }
    const single: Group = { accountIds: [row.id], itemIds: [] };
    groupOf.set(row.id, single);
    groups.push(single);
  }
  for (const item of input.negativeItems) {
    const owner = item.creditAccountId ? groupOf.get(item.creditAccountId) : undefined;
    if (owner) owner.itemIds.push(item.id);
    else groups.push({ accountIds: [], itemIds: [item.id] });
  }
  return groups;
}

export function buildBureauGrid(input: BureauGridInput): { accounts: BureauGridAccount[]; summary: GridSummary } {
  const effective = effectiveReportRows(input);
  const byTarget = correctionsByTarget(input.corrections);
  const findings = [...input.crossBureauFindings, ...input.timelineFindings];

  const accounts = groupRows(input).map((group): BureauGridAccount => {
    const rows = group.accountIds.map((id) => effective.accounts.get(id) as Effective<CreditAccountRow>);
    const items = group.itemIds.map((id) => effective.items.get(id) as Effective<NegativeItemRow>);
    const itemIds = new Set(group.itemIds);
    const accountIds = new Set(group.accountIds);

    const bureaus: Partial<Record<SpecificBureau, BureauCell>> = {};
    let unknownBureau: BureauCell | null = null;
    for (const row of rows) {
      const bureau = row.row.bureau as SpecificBureau | null;
      if (bureau && BUREAUS.includes(bureau)) bureaus[bureau] = cellFor(row);
      else unknownBureau = cellFor(row);
    }
    const firstCell = BUREAUS.map((bureau) => bureaus[bureau]).find(Boolean) ?? unknownBureau;
    const firstRow = firstCell ? effective.accounts.get(firstCell.rowId)?.row : undefined;
    const creditorName = firstRow?.creditorName ?? items[0]?.row.creditorName ?? '';

    const corrections = [
      ...rows.map((row) => ({ kind: 'credit_account' as const, id: row.row.id, corrected: row.corrected })),
      ...items.map((item) => ({ kind: 'negative_item' as const, id: item.row.id, corrected: item.corrected })),
    ].flatMap(({ kind, id, corrected }) => {
      const newestFirst = [...(byTarget.get(targetKey(kind, id)) ?? [])].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return corrected.map((field) => newestFirst.find((record) => record.field === field) as ItemCorrection).map((record) => ({
        targetKind: kind,
        targetId: id,
        field: record.field,
        original: record.field === 'account_number' ? maskAccountNumber(record.originalValue) : record.originalValue,
        corrected: record.field === 'account_number' ? maskAccountNumber(record.correctedValue) : record.correctedValue,
        by: (record.createdById && input.actorNames[record.createdById]) || 'Unknown',
        at: record.createdAt.toISOString(),
        reason: record.reason,
      }));
    });

    return {
      key: group.accountIds.length > 0 ? [...group.accountIds].sort().join('|') : `item:${group.itemIds[0]}`,
      creditorName,
      bureaus,
      unknownBureau,
      mismatchFields: mismatchFields(BUREAUS.flatMap((bureau) => (bureaus[bureau] ? [bureaus[bureau] as BureauCell] : []))),
      negativeItems: items.map(({ row, corrected }) => ({
        id: row.id,
        itemType: row.itemType,
        bureaus: itemBureaus(row),
        disposition: row.disposition,
        source: row.source,
        corrected: [...corrected],
        values: fieldValues('negative_item', row),
        suggestedReasonCode: input.suggestedReasonCodes[row.id] ?? null,
      })),
      findings: findings
        .filter((finding) => finding.accountIds.some((id) => accountIds.has(id)))
        .map(({ kind, tier, bureau, text }) => ({ kind, tier, bureau, text }))
        .sort((a, b) => (a.tier === b.tier ? 0 : a.tier === 'objective' ? -1 : 1)),
      disputes: input.disputes
        .filter((dispute) => dispute.negativeItemId !== null && itemIds.has(dispute.negativeItemId))
        .map((dispute) => ({
          id: dispute.id,
          negativeItemId: dispute.negativeItemId as string,
          bureau: dispute.bureau,
          // Column defaults: round 1, status draft.
          round: dispute.round ?? 1,
          status: dispute.status ?? 'draft',
          outcome: dispute.outcome,
        })),
      corrections,
      inNextRound: input.nextRound.filter((entry) => itemIds.has(entry.negativeItemId)),
      deletionCharges: input.deletionCharges
        .filter((charge) => charge.negativeItemId !== null && itemIds.has(charge.negativeItemId))
        .map(({ id, bureau, status, amountCents }) => ({ id, bureau, status, amountCents })),
    };
  });

  const itemsOnGrid = new Set(input.negativeItems.map((item) => item.id));
  const negativesByBureau: Record<SpecificBureau, number> = { transunion: 0, experian: 0, equifax: 0 };
  for (const { row } of effective.items.values()) {
    for (const bureau of itemBureaus(row)) negativesByBureau[bureau] += 1;
  }
  const disputesOnGrid = input.disputes.filter((dispute) => dispute.negativeItemId !== null && itemsOnGrid.has(dispute.negativeItemId));
  return {
    accounts,
    summary: {
      negativesByBureau,
      disputed: new Set(disputesOnGrid.map((dispute) => dispute.negativeItemId)).size,
      deleted: new Set(disputesOnGrid.filter((dispute) => dispute.outcome === 'deleted').map((dispute) => dispute.negativeItemId)).size,
      inNextRound: input.nextRound.filter((entry) => itemsOnGrid.has(entry.negativeItemId)).length,
    },
  };
}

function cellsOf(account: BureauGridAccount): BureauCell[] {
  return [...BUREAUS.flatMap((bureau) => (account.bureaus[bureau] ? [account.bureaus[bureau] as BureauCell] : [])), ...(account.unknownBureau ? [account.unknownBureau] : [])];
}

function matchesSearch(account: BureauGridAccount, search: string): boolean {
  const query = search.trim().toLowerCase();
  if (!query) return true;
  if (account.creditorName.toLowerCase().includes(query)) return true;
  return cellsOf(account).some((cell) => {
    const lastFour = (cell.accountNumberMasked ?? '').replace(/\D/g, '').slice(-4);
    return lastFour.length > 0 && lastFour.includes(query);
  });
}

/** Every active flag must hold (AND); search matches the creditor name or an account number's last four digits. */
export function filterGrid(accounts: BureauGridAccount[], filters: GridFilters): BureauGridAccount[] {
  return accounts.filter((account) =>
    (!filters.negatives || account.negativeItems.length > 0)
    && (!filters.differences || account.mismatchFields.length > 0)
    && (!filters.disputed || account.disputes.length > 0)
    && (!filters.notDisputing || account.negativeItems.some((item) => item.disposition === 'not_disputing'))
    && (!filters.inNextRound || account.inNextRound.length > 0)
    && matchesSearch(account, filters.search));
}

export const GRID_PAGE_SIZE = 60;

/** The first `pages` pages (at least one) of already-filtered rows, for "Show 60 more". */
export function pageGrid<T>(rows: T[], pages: number): { rows: T[]; total: number; remaining: number } {
  const shown = Math.min(rows.length, Math.max(1, Math.floor(pages)) * GRID_PAGE_SIZE);
  return { rows: rows.slice(0, shown), total: rows.length, remaining: rows.length - shown };
}
