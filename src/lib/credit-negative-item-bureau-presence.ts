import { getAccountPresence } from './credit-account-bureau-presence';
import type { ParsedAccount, ParsedAccountBureau, ParsedNegativeItem, DerogatoryAccount, DerogatoryBureauView } from './parsers/pdf-parser';

const SPECIFIC_BUREAUS: ParsedAccountBureau[] = ['transunion', 'experian', 'equifax'];

type NegativeItemPresence = {
  onTransunion: boolean;
  onExperian: boolean;
  onEquifax: boolean;
  transunionDate?: Date;
  experianDate?: Date;
  equifaxDate?: Date;
  transunionStatus?: string;
  experianStatus?: string;
  equifaxStatus?: string;
};

function hasDerogatoryEvidence(value?: string): boolean {
  return !!value && value !== '-';
}

const DEROGATORY_STATUS = /derogatory|collection|charge\s*-?\s*off|chargeoff|repossess|foreclos|bankrupt|late\s*\d+|\d+\s*days?\s*late/i;

/**
 * Whether this bureau reports the tradeline as negative. A date opened only shows the account is on the bureau,
 * not that it is derogatory there, so it never counts on its own.
 */
function isDerogatoryOnBureau(view: DerogatoryBureauView): boolean {
  if (typeof view.isDerogatory === 'boolean') return view.isDerogatory;
  if (DEROGATORY_STATUS.test(`${view.accountStatus ?? ''} ${view.paymentStatus ?? ''}`)) return true;
  return (view.paymentHistory?.maxLateDays ?? 0) >= 30;
}

function parseBureauDate(dateStr: string | undefined): Date | undefined {
  if (!hasDerogatoryEvidence(dateStr)) return undefined;
  const parsed = new Date(dateStr as string);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

export function getNegativeItemPresence(params: {
  item: ParsedNegativeItem;
  reportBureau: string | null;
  derogatoryMatch?: DerogatoryAccount;
  matchedAccount?: ParsedAccount;
}): NegativeItemPresence {
  const { item, reportBureau, derogatoryMatch, matchedAccount } = params;
  const reportBureauLower = reportBureau?.toLowerCase();

  if (derogatoryMatch) {
    const onTransunion = isDerogatoryOnBureau(derogatoryMatch.transunion);
    const onExperian = isDerogatoryOnBureau(derogatoryMatch.experian);
    const onEquifax = isDerogatoryOnBureau(derogatoryMatch.equifax);
    return {
      onTransunion,
      onExperian,
      onEquifax,
      transunionDate: onTransunion ? parseBureauDate(derogatoryMatch.transunion.accountDate) : undefined,
      experianDate: onExperian ? parseBureauDate(derogatoryMatch.experian.accountDate) : undefined,
      equifaxDate: onEquifax ? parseBureauDate(derogatoryMatch.equifax.accountDate) : undefined,
      transunionStatus: derogatoryMatch.transunion.accountStatus || derogatoryMatch.transunion.paymentStatus,
      experianStatus: derogatoryMatch.experian.accountStatus || derogatoryMatch.experian.paymentStatus,
      equifaxStatus: derogatoryMatch.equifax.accountStatus || derogatoryMatch.equifax.paymentStatus,
    };
  }

  if (matchedAccount) {
    const accountPresence = getAccountPresence(matchedAccount, reportBureau);

    return {
      onTransunion: accountPresence.onTransunion,
      onExperian: accountPresence.onExperian,
      onEquifax: accountPresence.onEquifax,
      transunionDate: accountPresence.transunionDate,
      experianDate: accountPresence.experianDate,
      equifaxDate: accountPresence.equifaxDate,
    };
  }

  if (reportBureauLower && SPECIFIC_BUREAUS.includes(reportBureauLower as ParsedAccountBureau)) {
    return {
      onTransunion: reportBureauLower === 'transunion',
      onExperian: reportBureauLower === 'experian',
      onEquifax: reportBureauLower === 'equifax',
      transunionDate: reportBureauLower === 'transunion' ? item.dateReported : undefined,
      experianDate: reportBureauLower === 'experian' ? item.dateReported : undefined,
      equifaxDate: reportBureauLower === 'equifax' ? item.dateReported : undefined,
    };
  }

  return {
    onTransunion: false,
    onExperian: false,
    onEquifax: false,
  };
}
