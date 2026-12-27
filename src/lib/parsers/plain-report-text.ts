import { DECRYPTION_FAILED } from '@/lib/db-encryption';
import { classifyCiphertextValue } from '@/lib/encryption';

export const REPORT_TEXT_ENCRYPTED = 'REPORT_TEXT_ENCRYPTED';

/** A report field that looks like one of our own encrypted values. No bureau or provider prints one. */
export class EncryptedReportTextError extends Error {
  readonly code = REPORT_TEXT_ENCRYPTED;
  constructor() {
    super('This report contains encrypted text, so it was not imported. Upload the original report.');
    this.name = 'EncryptedReportTextError';
  }
}

/**
 * Refuses a parsed report that holds an encryption envelope in any field. The storage helpers keep an existing
 * envelope as it is, so one planted in a report would later be shown decrypted. The raw text is not stored, only read.
 */
export function assertPlainReportText(parsed: { rawText?: unknown }): void {
  const { rawText: _rawText, ...fields } = parsed;
  const pending: unknown[] = [fields];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === 'string') {
      if (classifyCiphertextValue(value) !== 'plain' || value.trim() === DECRYPTION_FAILED) throw new EncryptedReportTextError();
    } else if (value && typeof value === 'object' && !(value instanceof Date)) {
      for (const child of Object.values(value)) pending.push(child);
    }
  }
}
