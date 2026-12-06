/** A run of mask characters followed by at most four visible characters, e.g. XXXX1234 or xxxx-xxxx-1234. */
const ALREADY_MASKED = /^[*xX•\-\s]{2,}[0-9A-Za-z]{0,4}$/;

/** Already-masked values pass through; anything else is reduced to its last four characters. */
export function maskAccountNumber(value: string | null | undefined): string | null {
  if (!value) return null;
  if (ALREADY_MASKED.test(value)) return value;
  return value.length <= 4 ? '****' : `****${value.slice(-4)}`;
}

/** The last four characters of a masked account value, or null when there is nothing to show. */
export function lastFour(masked: string | null | undefined): string | null {
  const visible = (masked ?? '').replace(/[^0-9A-Za-z]/g, '');
  const tail = visible.slice(-4);
  return /^[0-9A-Za-z]{4}$/.test(tail) && !/^[xX]{4}$/.test(tail) ? tail : null;
}

type CorrectionValues = { field: string; originalValue: string | null; correctedValue: string | null };

/** A correction safe to send to a browser: account number values are masked, every other field is kept. */
export function maskCorrectionValues<T extends CorrectionValues>(correction: T): T {
  if (correction.field !== 'account_number') return correction;
  return { ...correction, originalValue: maskAccountNumber(correction.originalValue), correctedValue: maskAccountNumber(correction.correctedValue) };
}
