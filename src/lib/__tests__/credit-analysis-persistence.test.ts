// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { buildPublicRecordRows, deriveReportDate, resolveInquiryDisputes, resolvePersonalInfoDisputes } from '@/lib/credit-analysis-persistence';
import { decryptPublicRecordData, encryptPublicRecordData } from '@/lib/db-encryption';
import { isCiphertextValue } from '@/lib/encryption';
import type { ParsedCreditData } from '@/lib/parsers/pdf-parser';

const base = (extra: object = {}) => ({ scores: {}, accounts: [], negativeItems: [], inquiries: [], summary: {}, rawText: '', ...extra }) as unknown as ParsedCreditData;
const context = { clientId: 'c1', reportId: 'r1', reportBureau: 'combined', now: new Date('2026-12-18') };

describe('public records', () => {
  it('encrypts court, reference number and plaintiff and leaves the rest readable', () => {
    const row = encryptPublicRecordData({ id: 'p1', recordType: 'Judgment', status: 'Open', courtName: 'Travis County', referenceNumber: 'CV-1', plaintiff: 'Midland' });
    expect(isCiphertextValue(row.courtName)).toBe(true);
    expect(isCiphertextValue(row.referenceNumber)).toBe(true);
    expect(isCiphertextValue(row.plaintiff)).toBe(true);
    expect(row.recordType).toBe('Judgment');
    expect(decryptPublicRecordData(row)).toMatchObject({ courtName: 'Travis County', referenceNumber: 'CV-1', plaintiff: 'Midland' });
  });

  it('keeps null columns null', () => {
    expect(encryptPublicRecordData({ courtName: null, plaintiff: null })).toEqual({ courtName: null, plaintiff: null });
  });

  it('writes one row per reporting bureau with its own filing date', () => {
    const rows = buildPublicRecordRows([{ type: 'Bankruptcy', status: 'Discharged', transunionFiled: '01/05/2019', experianFiled: '-', equifaxFiled: '2019' }], context);
    expect(rows.map((row) => row.bureau)).toEqual(['transunion', 'equifax']);
    expect(rows[0].filedDate).toEqual(new Date(Date.UTC(2019, 0, 5)));
    expect(rows[1].filedDate).toEqual(new Date(Date.UTC(2019, 0, 1)));
  });

  it('puts a record with no bureau dates on the report\'s own bureau, or skips the bureau on a combined report', () => {
    const records = [{ type: 'Tax Lien', status: 'Released' }];
    expect(buildPublicRecordRows(records, { ...context, reportBureau: 'experian' }).map((row) => row.bureau)).toEqual(['experian']);
    expect(buildPublicRecordRows(records, context).map((row) => row.bureau)).toEqual([null]);
  });

  it('ignores a record without a type and handles none at all', () => {
    expect(buildPublicRecordRows([{ type: ' ', status: '' }], context)).toEqual([]);
    expect(buildPublicRecordRows(undefined, context)).toEqual([]);
  });
});

describe('deriveReportDate', () => {
  const summary = { transunion: { reportDate: '11/05/2026' }, experian: { reportDate: '11/09/2026' }, equifax: { reportDate: '-' } };
  it('uses the single bureau\'s own date, or the latest for a combined report', () => {
    expect(deriveReportDate(base({ bureauSummary: summary }), 'transunion')).toEqual(new Date(Date.UTC(2026, 10, 5)));
    expect(deriveReportDate(base({ bureauSummary: summary }), 'combined')).toEqual(new Date(Date.UTC(2026, 10, 9)));
  });
  it('returns null when nothing is readable', () => {
    expect(deriveReportDate(base(), 'transunion')).toBeNull();
    expect(deriveReportDate(base({ bureauSummary: summary }), 'equifax')).toBeNull();
  });
});

describe('plain-provider lists', () => {
  it('builds inquiry rows from plain inquiries, normalising the bureau and the 2-year limit', () => {
    const rows = resolveInquiryDisputes(base({ inquiries: [{ creditorName: 'Chase', bureau: 'TransUnion', inquiryDate: new Date('2020-01-01') }, { creditorName: '' }] }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ creditorName: 'Chase', bureau: 'transunion', isPastFcraLimit: true });
  });

  it('builds personal info only for rows with a specific bureau', () => {
    const rows = resolvePersonalInfoDisputes(base({
      consumerProfile: {
        names: [{ firstName: 'Jane', lastName: 'Doe', bureau: 'equifax' }, { firstName: 'Nobody', lastName: 'Known' }],
        addresses: [{ street: '1 A St', city: 'X', state: 'TX', zipCode: '78701', addressType: 'previous', bureau: 'equifax' }],
        employers: [],
      },
    }));
    expect(rows).toEqual([
      { bureau: 'equifax', type: 'name', value: 'Jane Doe' },
      { bureau: 'equifax', type: 'previous_address', value: '1 A St, X, TX 78701' },
    ]);
  });

  it('returns nothing without a consumer profile', () => {
    expect(resolvePersonalInfoDisputes(base())).toEqual([]);
  });
});
