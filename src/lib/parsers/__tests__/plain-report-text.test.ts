// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { encrypt } from '@/lib/encryption';
import { assertPlainReportText, EncryptedReportTextError } from '@/lib/parsers/plain-report-text';
import { parseSmartCreditReport } from '@/lib/parsers/smartcredit-parser';

const html = (middle: string) => `<html><body><div class="consumer-profile"><div data-bureau="transunion">
  <span class="consumer-name">Jane ${middle} Smith</span></div></div></body></html>`;

describe('assertPlainReportText', () => {
  it('refuses an envelope a SmartCredit file splits into its own field', () => {
    const parsed = parseSmartCreditReport(html(encrypt('another client secret')!));
    expect(parsed.consumerProfile?.names[0]?.middleName).toMatch(/^v3:/);
    expect(() => assertPlainReportText(parsed)).toThrow(EncryptedReportTextError);
  });

  it('accepts ordinary report text, dates, numbers and empty values', () => {
    expect(() => assertPlainReportText(parseSmartCreditReport(html('Ann')))).not.toThrow();
    expect(() => assertPlainReportText({
      accounts: [{ creditorName: 'V3: BANK OF 12:30', accountNumber: '5178****', opened: new Date(), balance: 0, note: null, empty: '' }],
    } as never)).not.toThrow();
  });
});
