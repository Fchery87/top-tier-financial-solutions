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
};

export type LegacyTermsRow = {
  engagementId: string;
  clientId: string;
  serviceType: 'credit_audit' | 'credit_restoration';
  feeModel: string | null;
  amountCents: number | null;
  hasTerms: boolean;
  agreements: LegacyAgreementRow[];
};

export type LegacyTermsCandidate = {
  engagementId: string;
  clientId: string;
  agreementId: string;
  lockedAt: Date;
  prices: FeePrices;
};

/** Pure selection for the legacy backfill: which engagements get a locked flat-price terms row. */
export function selectLegacyTermsCandidates(rows: LegacyTermsRow[]): {
  candidates: LegacyTermsCandidate[];
  skipped: Array<{ engagementId: string; reason: string }>;
} {
  const candidates: LegacyTermsCandidate[] = [];
  const skipped: Array<{ engagementId: string; reason: string }> = [];
  for (const row of rows) {
    if (row.serviceType !== 'credit_restoration' || row.feeModel !== 'pay_per_delete' || row.hasTerms) continue;
    const signed = row.agreements
      .filter((agreement) => agreement.status === 'signed' && agreement.signedAt !== null && agreement.cancelledAt === null)
      .sort((a, b) => b.signedAt!.getTime() - a.signedAt!.getTime())[0];
    if (!signed) continue;
    try {
      candidates.push({
        engagementId: row.engagementId,
        clientId: row.clientId,
        agreementId: signed.id,
        lockedAt: signed.signedAt!,
        prices: legacyFlatPrices(row.amountCents ?? Number.NaN),
      });
    } catch (error) {
      if (!(error instanceof FeeTermsError)) throw error;
      skipped.push({ engagementId: row.engagementId, reason: error.message });
    }
  }
  return { candidates, skipped };
}
