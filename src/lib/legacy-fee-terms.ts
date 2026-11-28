import { formatCurrency } from '@/lib/format';
import { FeeTermsError, flatDeletionPrices, type FeePrices } from '@/lib/fee-terms';

/** Prices for a legacy flat-rate client. `flatDeletionPrices` does not validate, so this does. */
export function legacyFlatPrices(amountCents: number): FeePrices {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw new FeeTermsError('Legacy fee amount must be a positive safe integer number of cents');
  }
  return flatDeletionPrices(amountCents);
}

export type LegacyAgreementRow = {
  id: string;
  status: string | null;
  signedAt: Date | null;
  cancelledAt: Date | null;
  feeTermsSnapshot: string | null;
};

export type LegacyTermsRow = {
  engagementId: string;
  clientId: string;
  serviceType: 'credit_audit' | 'credit_restoration';
  feeModel: string | null;
  amountCents: number | null;
  hasTerms: boolean;
  /** Agreement ids already linked to any client_fee_terms row. */
  linkedAgreementIds: string[];
  agreements: LegacyAgreementRow[];
};

export type LegacyTermsCandidate = {
  engagementId: string;
  clientId: string;
  agreementId: string;
  lockedAt: Date;
  prices: FeePrices;
};

/** Whether the agreement's "Fee: $X ..." snapshot line matches the flat amount; true when no snapshot was stored. */
function snapshotMatchesAmount(snapshot: string | null, amountCents: number): boolean {
  if (!snapshot) return true;
  const expected = `Fee: ${formatCurrency(amountCents)}`;
  return snapshot.split('\n').some((line) => line === expected || line.startsWith(`${expected} `));
}

type Skip = { engagementId: string; reason: string };

/**
 * Pure selection for the legacy backfill: which engagements get a locked flat-price terms row.
 * Anything doubtful is skipped with a reason rather than guessed.
 */
export function selectLegacyTermsCandidates(rows: LegacyTermsRow[]): {
  candidates: LegacyTermsCandidate[];
  skipped: Skip[];
} {
  const picked: LegacyTermsCandidate[] = [];
  const skipped: Skip[] = [];
  for (const row of rows) {
    if (row.serviceType !== 'credit_restoration' || row.feeModel !== 'pay_per_delete' || row.hasTerms) continue;
    const signed = row.agreements
      .filter((agreement) => agreement.status === 'signed' && agreement.signedAt !== null && agreement.cancelledAt === null)
      .sort((a, b) => b.signedAt!.getTime() - a.signedAt!.getTime())[0];
    if (!signed) continue;
    if (row.linkedAgreementIds.includes(signed.id)) {
      skipped.push({ engagementId: row.engagementId, reason: `agreement ${signed.id} is already linked to other fee terms` });
      continue;
    }
    try {
      const prices = legacyFlatPrices(row.amountCents ?? Number.NaN);
      if (!snapshotMatchesAmount(signed.feeTermsSnapshot, row.amountCents as number)) {
        skipped.push({ engagementId: row.engagementId, reason: `fee plan amount does not match the signed agreement ${signed.id} snapshot` });
        continue;
      }
      picked.push({ engagementId: row.engagementId, clientId: row.clientId, agreementId: signed.id, lockedAt: signed.signedAt!, prices });
    } catch (error) {
      if (!(error instanceof FeeTermsError)) throw error;
      skipped.push({ engagementId: row.engagementId, reason: error.message });
    }
  }

  // One agreement may be linked to one engagement only: when several would share it, link none.
  const byAgreement = new Map<string, LegacyTermsCandidate[]>();
  for (const candidate of picked) byAgreement.set(candidate.agreementId, [...(byAgreement.get(candidate.agreementId) ?? []), candidate]);
  const candidates: LegacyTermsCandidate[] = [];
  for (const group of byAgreement.values()) {
    if (group.length === 1) candidates.push(group[0]);
    else for (const candidate of group) skipped.push({ engagementId: candidate.engagementId, reason: `ambiguous: agreement ${candidate.agreementId} matches ${group.length} engagements` });
  }
  return { candidates, skipped };
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Fails closed: --apply needs ALLOW_BACKFILL_APPLY=1 and either a local database host or the explicit
 * --i-know-this-is-not-production flag, and never the configured production URL.
 */
export function decideBackfillApply(input: {
  databaseUrl: string | undefined;
  productionUrl: string | undefined;
  allowApplyEnv: string | undefined;
  confirmFlag: boolean;
}): { ok: true } | { ok: false; reason: string } {
  if (!input.databaseUrl) return { ok: false, reason: 'DATABASE_URL is not set' };
  if (input.productionUrl && input.databaseUrl === input.productionUrl) {
    return { ok: false, reason: 'DATABASE_URL matches PRODUCTION_DATABASE_URL' };
  }
  if (input.allowApplyEnv !== '1') return { ok: false, reason: 'set ALLOW_BACKFILL_APPLY=1 to allow --apply' };
  let hostname: string;
  try {
    hostname = new URL(input.databaseUrl).hostname;
  } catch {
    return { ok: false, reason: 'DATABASE_URL could not be parsed' };
  }
  if (!LOCAL_HOSTS.has(hostname) && !input.confirmFlag) {
    return { ok: false, reason: 'database host is not local; pass --i-know-this-is-not-production to confirm it is not production' };
  }
  return { ok: true };
}
