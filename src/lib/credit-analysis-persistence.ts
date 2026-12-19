import { randomUUID } from 'crypto';
import type { publicRecords } from '@/db/schema';
import { encryptPublicRecordData } from '@/lib/db-encryption';
import { parseReportDate } from '@/lib/parsers/report-date';
import { buildInquiryDisputes } from '@/lib/parsers/identityiq-parser';
import type {
  ExtendedParsedCreditData,
  InquiryDisputeItem,
  ParsedConsumerProfile,
  ParsedCreditData,
  PersonalInfoDisputeItem,
  PublicRecord,
} from '@/lib/parsers/pdf-parser';

type Bureau = 'transunion' | 'experian' | 'equifax';
const BUREAUS: readonly Bureau[] = ['transunion', 'experian', 'equifax'];

function asBureau(value: string | null | undefined): Bureau | null {
  const lowered = value?.toLowerCase();
  return BUREAUS.find((bureau) => bureau === lowered) ?? null;
}

/**
 * The report's own date, parsed from the per-bureau report dates in the summary. A single-bureau
 * report uses its bureau's date; a combined one uses the latest bureau date for ALL bureaus (one report_date
 * per report row, so a bureau with an older date is treated as pulled on the latest date; deletion detection
 * and the timeline read this single date). Month-only and year-only text is ignored.
 */
export function deriveReportDate(parsed: ParsedCreditData, reportBureau: string | null): Date | null {
  const summary = (parsed as ExtendedParsedCreditData).bureauSummary;
  if (!summary) return null;
  const own = asBureau(reportBureau);
  if (own) return parseReportDate(summary[own]?.reportDate) ?? null;
  const dates = BUREAUS.map((bureau) => parseReportDate(summary[bureau]?.reportDate)).filter((date): date is Date => date !== undefined);
  return dates.length > 0 ? new Date(Math.max(...dates.map((date) => date.getTime()))) : null;
}

/** Inquiry rows for either provider: IdentityIQ builds them itself, any other parser gets them from its plain inquiries. */
export function resolveInquiryDisputes(parsed: ParsedCreditData): InquiryDisputeItem[] {
  const extended = parsed as ExtendedParsedCreditData;
  if (Array.isArray(extended.inquiryDisputes)) return extended.inquiryDisputes;
  return buildInquiryDisputes(parsed.inquiries ?? []);
}

/** Personal-information rows for either provider, built from the consumer profile when the parser gave none. */
export function resolvePersonalInfoDisputes(parsed: ParsedCreditData): PersonalInfoDisputeItem[] {
  const extended = parsed as ExtendedParsedCreditData;
  if (Array.isArray(extended.personalInfoDisputes)) return extended.personalInfoDisputes;
  return parsed.consumerProfile ? personalInfoFromProfile(parsed.consumerProfile) : [];
}

function personalInfoFromProfile(profile: ParsedConsumerProfile): PersonalInfoDisputeItem[] {
  const items: PersonalInfoDisputeItem[] = [];
  const add = (bureau: string | undefined, type: PersonalInfoDisputeItem['type'], value: string | undefined) => {
    const known = asBureau(bureau);
    const text = value?.trim();
    // A row needs a specific bureau to be disputable.
    if (!known || !text) return;
    items.push({ bureau: known, type, value: text });
  };

  for (const name of profile.names) {
    add(name.bureau, 'name', [name.firstName, name.middleName, name.lastName, name.suffix].filter(Boolean).join(' '));
  }
  for (const address of profile.addresses) {
    add(address.bureau, address.addressType === 'previous' ? 'previous_address' : 'current_address',
      `${address.street}, ${address.city}, ${address.state} ${address.zipCode}`);
  }
  for (const employer of profile.employers) add(employer.bureau, 'employer', employer.name);
  if (profile.dateOfBirth && !Number.isNaN(profile.dateOfBirth.getTime())) {
    const dob = profile.dateOfBirth.toISOString().slice(0, 10);
    for (const bureau of new Set(profile.names.map((name) => asBureau(name.bureau)).filter((b): b is Bureau => b !== null))) {
      add(bureau, 'date_of_birth', dob);
    }
  }
  return items;
}

/**
 * One public_records row per bureau that reports the record (ADR 0005). A record with no bureau
 * dates gets a single row on the report's own bureau, or none when the report is combined.
 * Court, reference number and plaintiff are encrypted when the parser supplies them.
 */
export function buildPublicRecordRows(
  records: PublicRecord[] | undefined,
  context: { clientId: string; reportId: string; reportBureau: string | null; now: Date },
) {
  const rows: Array<typeof publicRecords.$inferInsert> = [];
  for (const record of records ?? []) {
    if (!record.type?.trim()) continue;
    const filedByBureau: Array<[Bureau | null, string | undefined]> = [
      ['transunion', record.transunionFiled],
      ['experian', record.experianFiled],
      ['equifax', record.equifaxFiled],
    ];
    // A dash is the report's way of saying that bureau does not list the record.
    const reported = filedByBureau.filter(([, filed]) => filed && filed.trim() !== '' && filed.trim() !== '-');
    const targets: Array<[Bureau | null, string | undefined]> = reported.length > 0 ? reported : [[asBureau(context.reportBureau), undefined]];
    for (const [bureau, filed] of targets) {
      rows.push(encryptPublicRecordData({
        id: randomUUID(),
        clientId: context.clientId,
        creditReportId: context.reportId,
        bureau,
        recordType: record.type.trim(),
        status: record.status?.trim() || null,
        filedDate: parseReportDate(filed, { allowMonthYear: true, allowYearOnly: true }) ?? null,
        amount: null,
        courtName: null,
        referenceNumber: null,
        plaintiff: null,
        createdAt: context.now,
        updatedAt: context.now,
      }));
    }
  }
  return rows;
}
