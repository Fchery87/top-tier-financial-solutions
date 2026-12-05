import type { ItemCorrection } from '@/db/schema';
import type { BureauGridInput } from '@/lib/report-view/bureau-grid-model';
import type { CreditAccountRow, NegativeItemRow } from '@/lib/report-view/effective-items';

type DateInput = string | Date | null;
const toDate = (value: DateInput | undefined): Date | null =>
  value === undefined || value === null ? null : value instanceof Date ? value : new Date(`${value}T00:00:00Z`);

export function gridInput(partial: Partial<BureauGridInput> = {}): BureauGridInput {
  return {
    accounts: [],
    negativeItems: [],
    corrections: [],
    disputes: [],
    timelineFindings: [],
    crossBureauFindings: [],
    nextRound: [],
    deletionCharges: [],
    suggestedReasonCodes: {},
    actorNames: {},
    ...partial,
  };
}

/** A full credit_accounts row: every CrossBureauRow field present and null unless given. */
export function accountRow(partial: Partial<Omit<CreditAccountRow, 'dateOpened' | 'dateOfFirstDelinquency'>> & { dateOpened?: DateInput; dateOfFirstDelinquency?: DateInput } = {}): CreditAccountRow {
  const { dateOpened, dateOfFirstDelinquency, ...rest } = partial;
  return {
    id: 'a-1',
    creditReportId: 'r-1',
    clientId: 'c-1',
    creditorName: 'Midland',
    accountNumber: '****1234',
    accountType: null,
    accountStatus: null,
    balance: null,
    creditLimit: null,
    highCredit: null,
    monthlyPayment: null,
    pastDueAmount: null,
    paymentStatus: null,
    dateReported: null,
    bureau: 'transunion',
    paymentHistoryGrid: null,
    tradelineKey: null,
    originalCreditor: null,
    bureauStatedRemovalDate: null,
    dateOfLastPayment: null,
    dateOfLastActivity: null,
    isNegative: null,
    riskLevel: null,
    completenessScore: null,
    missingFields: null,
    remarks: null,
    createdAt: null,
    ...rest,
    dateOpened: dateOpened === undefined ? new Date('2020-03-01T00:00:00Z') : toDate(dateOpened),
    dateOfFirstDelinquency: toDate(dateOfFirstDelinquency),
  };
}

export function negativeRow(partial: Partial<NegativeItemRow> = {}): NegativeItemRow {
  return {
    id: 'n-1',
    creditReportId: 'r-1',
    clientId: 'c-1',
    creditAccountId: null,
    itemType: 'collection',
    creditorName: 'Midland',
    originalCreditor: null,
    amount: null,
    dateReported: null,
    dateOfLastActivity: null,
    dateOfFirstDelinquency: null,
    bureauStatedRemovalDate: null,
    bureau: null,
    onTransunion: false,
    onExperian: false,
    onEquifax: false,
    transunionDate: null,
    experianDate: null,
    equifaxDate: null,
    transunionStatus: null,
    experianStatus: null,
    equifaxStatus: null,
    riskSeverity: null,
    scoreImpact: null,
    recommendedAction: null,
    disputeReason: null,
    creditAccountMatchConfidence: null,
    notes: null,
    source: 'parsed',
    createdById: null,
    manualReason: null,
    disposition: 'disputable',
    dispositionReason: null,
    dispositionById: null,
    dispositionAt: null,
    createdAt: null,
    ...partial,
  };
}

export function correction(partial: Partial<ItemCorrection> = {}): ItemCorrection {
  return {
    id: 'k-1',
    clientId: 'c-1',
    creditReportId: 'r-1',
    targetKind: 'credit_account',
    targetId: 'a-1',
    field: 'creditor_name',
    originalValue: null,
    correctedValue: null,
    reason: 'Parser misread',
    createdById: 'u-1',
    createdAt: new Date('2026-12-01T00:00:00Z'),
    supersededAt: null,
    ...partial,
  };
}
