import { and, asc, eq, gt, isNull, or, type SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { db } from '@/db/client';
import {
  auditReports, bankAuthorizations, bureauDiscrepancies, clientAgreements, clientFeedback, clientIdentityDocuments,
  clientNotes, clients, clientSecondaryBureauFreezes, consumerProfiles, creditAccounts, creditorAddresses,
  deletionCharges, disputeLetterRevisions, disputeOutcomes, disputes, fcraComplianceItems, findingReviews,
  inquiryDisputes, invoiceLineItems, invoicePayments, invoices, itemCorrections, letterApprovals, messages, negativeItems,
  personalInfoDisputes, publicRecords, systemSettings,
} from '@/db/schema';
import type { EncryptionRotationRow, EncryptionRotationTable } from '@/lib/encryption-rotation';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const LLM_API_KEY_SETTING = 'llm.api_key';

type RotationSource = {
  table: PgTable;
  id: PgColumn;
  columns: Record<string, PgColumn>;
  /** Only these rows hold encrypted values. */
  only?: SQL;
};

/** Every table and column the rotation covers. A new encrypted column is added here and nowhere else in the rotation. */
export const ROTATION_SOURCES: Record<EncryptionRotationTable, RotationSource> = {
  clients: {
    table: clients,
    id: clients.id,
    columns: {
      firstName: clients.firstName,
      lastName: clients.lastName,
      dateOfBirth: clients.dateOfBirth,
      ssnLast4: clients.ssnLast4,
      streetAddress: clients.streetAddress,
      city: clients.city,
      state: clients.state,
      zipCode: clients.zipCode,
      phone: clients.phone,
      notes: clients.notes,
    },
  },
  credit_accounts: {
    table: creditAccounts,
    id: creditAccounts.id,
    columns: {
      creditorName: creditAccounts.creditorName,
      originalCreditor: creditAccounts.originalCreditor,
      remarks: creditAccounts.remarks,
      accountNumber: creditAccounts.accountNumber,
    },
  },
  negative_items: {
    table: negativeItems,
    id: negativeItems.id,
    columns: {
      creditorName: negativeItems.creditorName,
      originalCreditor: negativeItems.originalCreditor,
      notes: negativeItems.notes,
      manualReason: negativeItems.manualReason,
      dispositionReason: negativeItems.dispositionReason,
    },
  },
  disputes: {
    table: disputes,
    id: disputes.id,
    columns: {
      creditorName: disputes.creditorName,
      accountNumber: disputes.accountNumber,
      disputedFields: disputes.disputedFields,
      letterContent: disputes.letterContent,
      letterContextSnapshot: disputes.letterContextSnapshot,
      citedFindings: disputes.citedFindings,
      responseNotes: disputes.responseNotes,
      escalationReason: disputes.escalationReason,
    },
  },
  dispute_letter_revisions: {
    table: disputeLetterRevisions,
    id: disputeLetterRevisions.id,
    columns: {
      content: disputeLetterRevisions.content,
      lintFindings: disputeLetterRevisions.lintFindings,
      promptUsed: disputeLetterRevisions.promptUsed,
    },
  },
  item_corrections: {
    table: itemCorrections,
    id: itemCorrections.id,
    columns: {
      originalValue: itemCorrections.originalValue,
      correctedValue: itemCorrections.correctedValue,
      reason: itemCorrections.reason,
    },
  },
  finding_reviews: {
    table: findingReviews,
    id: findingReviews.id,
    columns: {
      findingText: findingReviews.findingText,
      findingTextHash: findingReviews.findingTextHash,
    },
  },
  bureau_discrepancies: {
    table: bureauDiscrepancies,
    id: bureauDiscrepancies.id,
    columns: {
      creditorName: bureauDiscrepancies.creditorName,
      accountNumber: bureauDiscrepancies.accountNumber,
      valueTransunion: bureauDiscrepancies.valueTransunion,
      valueExperian: bureauDiscrepancies.valueExperian,
      valueEquifax: bureauDiscrepancies.valueEquifax,
      disputeRecommendation: bureauDiscrepancies.disputeRecommendation,
      notes: bureauDiscrepancies.notes,
    },
  },
  inquiry_disputes: {
    table: inquiryDisputes,
    id: inquiryDisputes.id,
    columns: { creditorName: inquiryDisputes.creditorName },
  },
  bank_authorizations: {
    table: bankAuthorizations,
    id: bankAuthorizations.id,
    columns: { accountNumberEncrypted: bankAuthorizations.accountNumberEncrypted },
  },
  system_settings: {
    table: systemSettings,
    id: systemSettings.id,
    columns: { settingValue: systemSettings.settingValue },
    // Every secret setting is stored encrypted; llm.api_key is secret even if the flag is missing.
    only: or(eq(systemSettings.isSecret, true), eq(systemSettings.settingKey, LLM_API_KEY_SETTING)),
  },
  consumer_profiles: {
    table: consumerProfiles,
    id: consumerProfiles.id,
    columns: {
      firstName: consumerProfiles.firstName,
      middleName: consumerProfiles.middleName,
      lastName: consumerProfiles.lastName,
      ssnLast4: consumerProfiles.ssnLast4,
      dateOfBirth: consumerProfiles.dateOfBirth,
      addressStreet: consumerProfiles.addressStreet,
      addressCity: consumerProfiles.addressCity,
      addressState: consumerProfiles.addressState,
      addressZip: consumerProfiles.addressZip,
      employer: consumerProfiles.employer,
    },
  },
  personal_info_disputes: {
    table: personalInfoDisputes,
    id: personalInfoDisputes.id,
    columns: { value: personalInfoDisputes.value },
  },
  public_records: {
    table: publicRecords,
    id: publicRecords.id,
    columns: { courtName: publicRecords.courtName, referenceNumber: publicRecords.referenceNumber, plaintiff: publicRecords.plaintiff },
  },
  deletion_charges: {
    table: deletionCharges,
    id: deletionCharges.id,
    columns: {
      creditorName: deletionCharges.creditorName,
      matchSignals: deletionCharges.matchSignals,
      rejectionReason: deletionCharges.rejectionReason,
      reversalReason: deletionCharges.reversalReason,
    },
  },
  creditor_addresses: {
    table: creditorAddresses,
    id: creditorAddresses.id,
    columns: { street: creditorAddresses.street },
  },
  dispute_outcomes: {
    table: disputeOutcomes,
    id: disputeOutcomes.id,
    columns: {
      creditorName: disputeOutcomes.creditorName,
      notes: disputeOutcomes.notes,
    },
  },
  audit_reports: {
    table: auditReports,
    id: auditReports.id,
    columns: { reportHtml: auditReports.reportHtml },
  },
  fcra_compliance_items: {
    table: fcraComplianceItems,
    id: fcraComplianceItems.id,
    columns: { creditorName: fcraComplianceItems.creditorName },
  },
  invoice_line_items: {
    table: invoiceLineItems,
    id: invoiceLineItems.id,
    columns: { description: invoiceLineItems.description },
  },
  client_notes: {
    table: clientNotes,
    id: clientNotes.id,
    columns: { content: clientNotes.content },
  },
  messages: {
    table: messages,
    id: messages.id,
    columns: { content: messages.content },
  },
  client_feedback: {
    table: clientFeedback,
    id: clientFeedback.id,
    columns: { comment: clientFeedback.comment },
  },
  client_identity_documents: {
    table: clientIdentityDocuments,
    id: clientIdentityDocuments.id,
    columns: {
      notes: clientIdentityDocuments.notes,
      rejectionReason: clientIdentityDocuments.rejectionReason,
    },
  },
  client_secondary_bureau_freezes: {
    table: clientSecondaryBureauFreezes,
    id: clientSecondaryBureauFreezes.id,
    columns: { notes: clientSecondaryBureauFreezes.notes },
  },
  invoice_payments: {
    table: invoicePayments,
    id: invoicePayments.id,
    columns: { notes: invoicePayments.notes },
  },
  client_agreements: {
    table: clientAgreements,
    id: clientAgreements.id,
    columns: {
      cancellationReason: clientAgreements.cancellationReason,
      content: clientAgreements.content,
      signatureData: clientAgreements.signatureData,
      feeTermsSnapshot: clientAgreements.feeTermsSnapshot,
    },
  },
  letter_approvals: {
    table: letterApprovals,
    id: letterApprovals.id,
    columns: { signatureText: letterApprovals.signatureText },
  },
  invoices: {
    table: invoices,
    id: invoices.id,
    columns: {
      description: invoices.description,
      refundReason: invoices.refundReason,
    },
  },
};

async function selectRotationRows(reader: Pick<typeof db, 'select'>, table: EncryptionRotationTable, condition: SQL | undefined, limit: number): Promise<EncryptionRotationRow[]> {
  const source = ROTATION_SOURCES[table];
  const rows = await reader
    .select({ rowId: source.id, ...source.columns })
    .from(source.table)
    .where(and(source.only, condition))
    .orderBy(asc(source.id))
    .limit(limit) as Array<Record<string, string | null>>;
  return rows.map(({ rowId, ...values }) => ({ id: String(rowId), values }));
}

export function fetchRotationRows(reader: Pick<typeof db, 'select'>, input: { table: EncryptionRotationTable; afterId: string | null; limit: number }) {
  return selectRotationRows(reader, input.table, input.afterId ? gt(ROTATION_SOURCES[input.table].id, input.afterId) : undefined, input.limit);
}

export async function fetchRotationRow(reader: Pick<typeof db, 'select'>, input: { table: EncryptionRotationTable; rowId: string }) {
  const [row] = await selectRotationRows(reader, input.table, eq(ROTATION_SOURCES[input.table].id, input.rowId), 1);
  return row ?? null;
}

/**
 * Compare-and-swap: writes only while every rotated column still holds the value that was read. False means someone
 * changed the row in between, and nothing was written.
 */
export async function updateRotationRow(tx: Pick<Tx, 'update'>, input: {
  table: EncryptionRotationTable;
  rowId: string;
  values: Record<string, string | null>;
  expected: Record<string, string | null>;
}): Promise<boolean> {
  const source = ROTATION_SOURCES[input.table];
  const unchanged = Object.keys(input.values).map((field) => {
    const column = source.columns[field];
    const expectedValue = input.expected[field];
    if (!column || expectedValue === undefined) throw new Error('Rotation wrote a column it did not read');
    return expectedValue === null ? isNull(column) : eq(column, expectedValue);
  });
  const written = await tx
    .update(source.table)
    .set(input.values)
    .where(and(eq(source.id, input.rowId), source.only, ...unchanged))
    .returning({ id: source.id });
  return written.length === 1;
}
