/**
 * Database Encryption Helper
 * Provides utilities for encrypting/decrypting data at the database boundary
 *
 * PII Fields to encrypt:
 * - clients: firstName, lastName, dateOfBirth, ssnLast4, streetAddress, city, state, zipCode, phone
 * - creditAccounts: creditorName, originalCreditor
 * - negativeItems: creditorName, originalCreditor
 * - disputeOutcomes: creditorName
 * - auditReports: reportHtml
 * - consumerProfiles: firstName, lastName, ssnLast4, dateOfBirth, addressStreet, employer
 * - personalInfoDisputes: value
 */

import { classifyCiphertextValue, decrypt, encrypt } from './encryption';
import { logServerEvent } from '@/lib/server-logger';

// List of fields that should be encrypted in each table
export const ENCRYPTED_FIELDS = {
  clients: [
    'firstName',
    'lastName',
    'dateOfBirth',
    'ssnLast4',
    'streetAddress',
    'city',
    'state',
    'zipCode',
    'phone',
  ] as const,

  creditAccounts: [
    'creditorName',
    'originalCreditor',
    'remarks',
  ] as const,

  deletionCharges: ['creditorName', 'matchSignals'] as const,
  negativeItems: [
    'creditorName',
    'originalCreditor',
  ] as const,

  disputes: [
    'creditorName',
    'disputedFields',
    'letterContent',
    'citedFindings',
  ] as const,

  disputeLetterRevisions: ['content'] as const,
  itemCorrections: ['originalValue', 'correctedValue'] as const,
  findingReviews: ['findingText'] as const,
  bureauDiscrepancies: [
    'creditorName',
    'accountNumber',
    'valueTransunion',
    'valueExperian',
    'valueEquifax',
    'disputeRecommendation',
    'notes',
  ] as const,
  inquiryDisputes: ['creditorName'] as const,

  consumerProfiles: [
    'firstName',
    'lastName',
    'ssnLast4',
    'dateOfBirth',
    'addressStreet',
    'employer',
  ] as const,

  personalInfoDisputes: [
    'value',
  ] as const,

  publicRecords: [
    'courtName',
    'referenceNumber',
    'plaintiff',
  ] as const,

  creditorAddresses: ['street'] as const,
  disputeOutcomes: ['creditorName'] as const,
  auditReports: ['reportHtml'] as const,
};

type ClientEncryptedField = (typeof ENCRYPTED_FIELDS.clients)[number];

export type ClientEncryptionFields = {
  firstName: string;
  lastName: string;
  dateOfBirth: string | null;
  ssnLast4: string | null;
  streetAddress: string | null;
  city: string | null;
  state: string | null;
  zipCode: string | null;
  phone: string | null;
};

export type ClientEncryptionInput = Partial<ClientEncryptionFields>;

/** Value decryptClientData and friends return for a field that could not be decrypted. */
export const DECRYPTION_FAILED = '[decryption-failed]';

/** Display placeholders and malformed encryption envelopes are never matching signals. */
export function readableIdentity(value: string): string | null {
  const result = safeDecryptValue(value);
  if (typeof result !== 'string' || !result.trim() || result.trim() === DECRYPTION_FAILED
    || /^(?:v\d+:|[a-f0-9]{32}:)/i.test(result.trim())) {
    return null;
  }
  return result;
}

export function readableDecryptedValue(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.trim() && value.trim() !== DECRYPTION_FAILED ? value : null;
}

function safeDecryptValue(value: unknown): unknown {
  if (!value) return value;

  const classification = classifyCiphertextValue(value);
  if (classification === 'plain') {
    return value;
  }

  if (classification === 'damaged') {
    logServerEvent({
      level: 'error',
      event: 'server.lib.db.encryption.decrypt.failed',
      error: new Error('Damaged encryption envelope'),
    });
    return DECRYPTION_FAILED;
  }

  try {
    return decrypt(value as string);
  } catch (error) {
    logServerEvent({
      level: 'error',
      event: 'server.lib.db.encryption.decrypt.failed',
      error,
    });
    return DECRYPTION_FAILED;
  }
}

/**
 * Encrypt PII before inserting into database
 * Usage in API routes:
 *   const encrypted = encryptClientData({firstName: 'John', ...});
 *   await db.insert(clients).values(encrypted);
 */
export function encryptClientData(data: ClientEncryptionFields): ClientEncryptionFields;
export function encryptClientData(data: ClientEncryptionInput): ClientEncryptionInput;
export function encryptClientData(data: ClientEncryptionInput): ClientEncryptionInput {
  const encrypted = { ...data };

  for (const field of ENCRYPTED_FIELDS.clients satisfies readonly ClientEncryptedField[]) {
    const value = encrypted[field];
    if (value) {
      const encryptedValue = encrypt(value);
      if (encryptedValue) {
        encrypted[field] = encryptedValue;
      }
    }
  }

  return encrypted;
}

/**
 * Decrypt PII after retrieving from database
 * Usage in API routes:
 *   const [dbRecord] = await db.select().from(clients).where(...);
 *   const decrypted = decryptClientData(dbRecord);
 */
export function decryptClientData(data: Record<string, unknown>) {
  const decrypted = { ...data };

  for (const field of ENCRYPTED_FIELDS.clients) {
    if (field in decrypted && decrypted[field]) {
      decrypted[field] = safeDecryptValue(decrypted[field]);
    }
  }

  return decrypted;
}

function encryptOnce(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value === '') return '';
  const classification = classifyCiphertextValue(value);
  if (classification === 'damaged') {
    throw new Error('Refusing to encrypt a damaged encryption envelope');
  }
  return classification === 'ciphertext' ? value : encrypt(value);
}

function decryptStrictValue(value: string | null | undefined, label: string): string | null {
  if (value === null || value === undefined) return null;
  if (value === '') return '';
  const classification = classifyCiphertextValue(value);
  if (classification === 'plain') return value;
  if (classification === 'damaged') {
    logServerEvent({
      level: 'error',
      event: 'server.lib.db.encryption.decrypt.failed',
      error: new Error(`Damaged encryption envelope for ${label}`),
    });
    throw new Error(`Unreadable ${label}`);
  }
  const plaintext = decrypt(value);
  if (plaintext === null) throw new Error(`Unreadable ${label}`);
  return plaintext;
}

/**
 * Encrypt credit account data
 */
export function encryptCreditAccountData(data: Record<string, unknown>) {
  const encrypted = { ...data };

  for (const field of ENCRYPTED_FIELDS.creditAccounts) {
    if (field in encrypted && encrypted[field]) {
      encrypted[field] = encryptOnce(String(encrypted[field]));
    }
  }

  return encrypted;
}

/**
 * Decrypt credit account data
 */
export function decryptCreditAccountData(data: Record<string, unknown>) {
  const decrypted = { ...data };

  for (const field of ENCRYPTED_FIELDS.creditAccounts) {
    if (field in decrypted && decrypted[field]) {
      decrypted[field] = safeDecryptValue(decrypted[field]);
    }
  }

  return decrypted;
}

/** Readable `credit_accounts.remarks`: decrypted (legacy plaintext passes through), null when unreadable. */
export function readableAccountRemarks(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value === '') return '';
  return readableDecryptedValue(safeDecryptValue(value) as string | null | undefined);
}

/**
 * An account row's remarks for the dispute-notation checks. `remarksUnreadable` keeps remarks that cannot be read apart
 * from remarks the bureau never printed: only the second may become "not marked as disputed" in a letter.
 */
export function accountRemarksFields(value: string | null | undefined): { remarks: string | null; remarksUnreadable?: true } {
  return value && safeDecryptValue(value) === DECRYPTION_FAILED
    ? { remarks: null, remarksUnreadable: true }
    : { remarks: readableAccountRemarks(value) };
}

export function encryptChargeCreditor(name: string): string {
  const ciphertext = encryptOnce(name);
  if (!ciphertext) throw new Error('Missing deletion charge creditor');
  return ciphertext;
}

/** `deletion_charges.match_signals` for a write: encrypted once, null preserved. */
export function encryptMatchSignals(signals: string | null | undefined): string | null {
  return encryptOnce(signals);
}

/** `deletion_charges.match_signals` as read. Legacy rows hold plain JSON. Throws on undecryptable ciphertext. */
export function readableMatchSignals(stored: string | null | undefined): string | null {
  return decryptStrictValue(stored, 'deletion charge match signals');
}

/** Legacy charges contain plaintext. Refuse unreadable ciphertext rather than invoicing it. */
export function readableCharge<T extends { creditorName: string }>(charge: T): T {
  if (!charge.creditorName) return charge;
  const classification = classifyCiphertextValue(charge.creditorName);
  if (classification === 'plain') return charge;
  if (classification === 'damaged') throw new Error('Unreadable deletion charge creditor');
  const creditorName = decrypt(charge.creditorName);
  if (!creditorName) throw new Error('Unreadable deletion charge creditor');
  return { ...charge, creditorName };
}

export function encryptNegativeItemData(data: Record<string, unknown>) {
  const encrypted = { ...data };

  for (const field of ENCRYPTED_FIELDS.negativeItems) {
    if (field in encrypted && encrypted[field]) {
      encrypted[field] = encryptOnce(String(encrypted[field]));
    }
  }

  return encrypted;
}

/**
 * Decrypt negative item data
 */
export function decryptNegativeItemData(data: Record<string, unknown>) {
  const decrypted = { ...data };

  for (const field of ENCRYPTED_FIELDS.negativeItems) {
    if (field in decrypted && decrypted[field]) {
      decrypted[field] = safeDecryptValue(decrypted[field]);
    }
  }

  return decrypted;
}

/**
 * Encrypt dispute data
 */
export function encryptDisputeData(data: Record<string, unknown>) {
  const encrypted = { ...data };

  for (const field of ENCRYPTED_FIELDS.disputes) {
    if (field in encrypted && encrypted[field]) {
      encrypted[field] = encryptOnce(String(encrypted[field]));
    }
  }

  return encrypted;
}

/** `disputes.letter_content` and `dispute_letter_revisions.content` for a write: encrypted once, byte-exact. */
export function encryptLetterContent(content: string): string {
  // Text already in envelope form is kept only when it opens; otherwise it would be stored and never be readable.
  if (classifyCiphertextValue(content) === 'ciphertext') readableLetterContent(content);
  const ciphertext = encryptOnce(content);
  if (!ciphertext) throw new Error('Refusing to store an empty letter');
  return ciphertext;
}

/**
 * `disputes.letter_content` / `dispute_letter_revisions.content` as read.
 * Legacy plaintext (including prose starting with `v2:` or `v3:`) passes through byte-for-byte.
 * Throws on undecryptable ciphertext so unreadable letters are never shown, mailed, or silently replaced.
 */
export function readableLetterContent(stored: string | null | undefined): string | null {
  return decryptStrictValue(stored, 'letter content');
}

/** List-view helper for `disputes.letter_content`: returns null (logging without content) when undecryptable. */
export function readableOptionalLetterContent(stored: string | null | undefined): string | null {
  if (stored === null || stored === undefined) return null;
  if (stored === '') return '';
  const result = safeDecryptValue(stored);
  return typeof result === 'string' && result !== DECRYPTION_FAILED ? result : null;
}

/** `disputes.cited_findings` for a write: encrypted once, null preserved. */
export function encryptCitedFindings(json: string | null | undefined): string | null {
  return encryptOnce(json);
}

/** `disputes.cited_findings` as read. Legacy plain JSON passes through; throws on undecryptable ciphertext. */
export function readableCitedFindings(stored: string | null | undefined): string | null {
  return decryptStrictValue(stored, 'cited findings');
}

/** `finding_reviews.finding_text` for a write: encrypted once. */
export function encryptFindingText(text: string): string {
  const ciphertext = encryptOnce(text);
  if (!ciphertext) throw new Error('Missing finding text');
  return ciphertext;
}

/** `finding_reviews.finding_text` as read. Legacy plaintext passes through; throws on undecryptable ciphertext. */
export function readableFindingText(stored: string): string {
  const result = decryptStrictValue(stored, 'finding text');
  if (result === null) throw new Error('Unreadable finding text');
  return result;
}

/** `item_corrections.original_value` / `corrected_value` for a write: encrypted once, null preserved. */
export function encryptItemCorrectionValue(value: string | null | undefined): string | null {
  return encryptOnce(value);
}

/** `item_corrections` row as read for Effective Values or display: throws on undecryptable ciphertext. */
export function decryptItemCorrectionData<T extends { originalValue?: string | null; correctedValue?: string | null }>(row: T): T {
  return {
    ...row,
    ...(row.originalValue !== undefined ? { originalValue: decryptStrictValue(row.originalValue, 'item correction original value') } : {}),
    ...(row.correctedValue !== undefined ? { correctedValue: decryptStrictValue(row.correctedValue, 'item correction corrected value') } : {}),
  };
}

/** `item_corrections` row read for validation in `saveCorrection`: returns `DECRYPTION_FAILED` so callers map to 409. */
export function safeDecryptItemCorrectionData<T extends { originalValue?: string | null; correctedValue?: string | null }>(row: T): T {
  return {
    ...row,
    ...(row.originalValue !== undefined ? { originalValue: row.originalValue ? (safeDecryptValue(row.originalValue) as string | null) : row.originalValue } : {}),
    ...(row.correctedValue !== undefined ? { correctedValue: row.correctedValue ? (safeDecryptValue(row.correctedValue) as string | null) : row.correctedValue } : {}),
  };
}

/** Encrypt all sensitive text/value columns of a `bureau_discrepancies` row (nulls preserved, never double-encrypted). */
export function encryptBureauDiscrepancyData<T extends Record<string, unknown>>(data: T): T {
  const encrypted: Record<string, unknown> = { ...data };
  for (const field of ENCRYPTED_FIELDS.bureauDiscrepancies) {
    const value = encrypted[field];
    if (typeof value === 'string' && value.length > 0) {
      encrypted[field] = encryptOnce(value);
    }
  }
  return encrypted as T;
}

/** Decrypt all sensitive text/value columns of a `bureau_discrepancies` row; throws on undecryptable ciphertext. */
export function decryptBureauDiscrepancyData<T extends Record<string, unknown>>(data: T): T {
  const decrypted: Record<string, unknown> = { ...data };
  for (const field of ENCRYPTED_FIELDS.bureauDiscrepancies) {
    const value = decrypted[field];
    if (typeof value === 'string' && value.length > 0) {
      decrypted[field] = decryptStrictValue(value, `bureau discrepancy ${field}`);
    }
  }
  return decrypted as T;
}

/** Encrypt `bureau_discrepancies.notes` (or other optional text column) once, preserving null. */
export function encryptOptionalText(value: string | null | undefined): string | null {
  return encryptOnce(value);
}

/** Encrypt `inquiry_disputes.creditor_name` before insert/update. */
export function encryptInquiryDisputeData<T extends Record<string, unknown>>(data: T): T {
  const encrypted: Record<string, unknown> = { ...data };
  for (const field of ENCRYPTED_FIELDS.inquiryDisputes) {
    const value = encrypted[field];
    if (typeof value === 'string' && value.length > 0) {
      encrypted[field] = encryptOnce(value);
    }
  }
  return encrypted as T;
}

/** Sensitive inner string fields of `disputes.letter_context_snapshot.items[*]`. Structural keys (`id`, `kind`, `bureau`, `itemType`, `bureauTemplate`) stay plain. */
export const SNAPSHOT_SENSITIVE_STRING_FIELDS = [
  'creditorName',
  'originalCreditor',
  'accountNumber',
  'dateReported',
  'remarks',
  'disputedValue',
] as const;

/** Sensitive inner numeric-or-string fields of `disputes.letter_context_snapshot.items[*]`. */
export const SNAPSHOT_SENSITIVE_NUMERIC_FIELDS = [
  'amount',
  'balance',
] as const;

/** Encrypt sensitive inner fields of a single `letter_context_snapshot.items[*]` entry; structural fields stay plain. */
export function encryptSnapshotItem<T extends Record<string, unknown>>(item: T): T {
  const encrypted: Record<string, unknown> = { ...item };
  for (const field of SNAPSHOT_SENSITIVE_STRING_FIELDS) {
    const value = encrypted[field];
    if (typeof value === 'string' && value.length > 0) {
      encrypted[field] = encryptOnce(value);
    }
  }
  for (const field of SNAPSHOT_SENSITIVE_NUMERIC_FIELDS) {
    const value = encrypted[field];
    if (typeof value === 'number' && Number.isFinite(value)) {
      encrypted[field] = encrypt(String(value));
    } else if (typeof value === 'string' && value.length > 0) {
      encrypted[field] = encryptOnce(value);
    }
  }
  return encrypted as T;
}

/**
 * Decrypt sensitive inner fields of a single `letter_context_snapshot.items[*]` entry.
 * Legacy plaintext values pass through. Unreadable ciphertext yields `DECRYPTION_FAILED` on string fields
 * (so letter lint fails closed via `creditorUnverifiable: true`) and `undefined` on numeric fields.
 */
export function decryptSnapshotItem<T extends Record<string, unknown>>(item: T): T {
  const decrypted: Record<string, unknown> = { ...item };
  for (const field of SNAPSHOT_SENSITIVE_STRING_FIELDS) {
    const value = decrypted[field];
    if (typeof value === 'string' && value.length > 0) {
      decrypted[field] = safeDecryptValue(value);
    }
  }
  for (const field of SNAPSHOT_SENSITIVE_NUMERIC_FIELDS) {
    const value = decrypted[field];
    if (typeof value === 'string' && value.length > 0 && classifyCiphertextValue(value) !== 'plain') {
      const plain = safeDecryptValue(value);
      if (typeof plain === 'string' && plain !== DECRYPTION_FAILED) {
        const numeric = Number(plain);
        decrypted[field] = Number.isFinite(numeric) ? numeric : plain;
      } else {
        decrypted[field] = undefined;
      }
    }
  }
  return decrypted as T;
}

/** A creditor-name column for a write (disputes, dispute outcomes, original creditors): encrypted once, ciphertext is kept. */
export function encryptCreditorName(value: string | null | undefined): string | null {
  if (!value) return null;
  return encryptOnce(value);
}

/** A creditor-name column as read: decrypted (legacy plaintext passes through), null when it cannot be read. */
export function readableCreditorName(value: string | null | undefined): string | null {
  return readableDecryptedValue(safeDecryptValue(value) as string | null | undefined);
}

/** audit_reports.report_html for a write: the snapshot names the client and their creditors. */
export function encryptReportHtml(html: string): string {
  const ciphertext = encrypt(html);
  if (!ciphertext) throw new Error('Refusing to store an empty audit report');
  return ciphertext;
}

/** audit_reports.report_html as served. Older rows are plain HTML. Throws rather than serving an unreadable snapshot. */
export function readableReportHtml(stored: string): string {
  const classification = classifyCiphertextValue(stored);
  if (classification === 'plain') return stored;
  if (classification === 'damaged') throw new Error('Unreadable audit report');
  const html = decrypt(stored);
  if (!html) throw new Error('Unreadable audit report');
  return html;
}

/**
 * Decrypt dispute data
 */
export function decryptDisputeData(data: Record<string, unknown>) {
  const decrypted = { ...data };

  for (const field of ENCRYPTED_FIELDS.disputes) {
    if (field in decrypted && decrypted[field]) {
      decrypted[field] = safeDecryptValue(decrypted[field]);
    }
  }

  return decrypted;
}

/**
 * Encrypt credit-report consumer profile PII before insert. `dateOfBirth` may be a Date
 * (parser output); it is stored as an ISO string so the column can hold ciphertext.
 */
export function encryptConsumerProfileData<T extends Record<string, unknown>>(
  data: T,
): Omit<T, 'dateOfBirth'> & { dateOfBirth?: string | null } {
  const encrypted: Record<string, unknown> = { ...data };

  if (encrypted.dateOfBirth instanceof Date) {
    encrypted.dateOfBirth = encrypted.dateOfBirth.toISOString();
  }

  for (const field of ENCRYPTED_FIELDS.consumerProfiles) {
    const value = encrypted[field];
    if (typeof value === 'string' && value) {
      encrypted[field] = encrypt(value);
    }
  }

  return encrypted as Omit<T, 'dateOfBirth'> & { dateOfBirth?: string | null };
}

/** Decrypt consumer profile PII read from the database (legacy plaintext passes through). */
export function decryptConsumerProfileData<T extends Record<string, unknown>>(data: T): T {
  const decrypted: Record<string, unknown> = { ...data };

  for (const field of ENCRYPTED_FIELDS.consumerProfiles) {
    if (field in decrypted && decrypted[field]) {
      decrypted[field] = safeDecryptValue(decrypted[field]);
    }
  }

  return decrypted as T;
}

/** Encrypt a personal-information dispute value (name, DOB, address, employer) before insert. */
export function encryptPersonalInfoDisputeData<T extends Record<string, unknown>>(data: T): T {
  const encrypted: Record<string, unknown> = { ...data };

  for (const field of ENCRYPTED_FIELDS.personalInfoDisputes) {
    const value = encrypted[field];
    if (typeof value === 'string' && value) {
      encrypted[field] = encrypt(value);
    }
  }

  return encrypted as T;
}

/** Decrypt a personal-information dispute row read from the database. */
export function decryptPersonalInfoDisputeData<T extends Record<string, unknown>>(data: T): T {
  const decrypted: Record<string, unknown> = { ...data };

  for (const field of ENCRYPTED_FIELDS.personalInfoDisputes) {
    if (field in decrypted && decrypted[field]) {
      decrypted[field] = safeDecryptValue(decrypted[field]);
    }
  }

  return decrypted as T;
}

/** Encrypt a public record's court, reference number and plaintiff before insert. */
export function encryptPublicRecordData<T extends Record<string, unknown>>(data: T): T {
  const encrypted: Record<string, unknown> = { ...data };

  for (const field of ENCRYPTED_FIELDS.publicRecords) {
    const value = encrypted[field];
    if (typeof value === 'string' && value) {
      encrypted[field] = encrypt(value);
    }
  }

  return encrypted as T;
}

/** Decrypt a public record row read from the database (legacy plaintext passes through). */
export function decryptPublicRecordData<T extends Record<string, unknown>>(data: T): T {
  const decrypted: Record<string, unknown> = { ...data };

  for (const field of ENCRYPTED_FIELDS.publicRecords) {
    if (field in decrypted && decrypted[field]) {
      decrypted[field] = safeDecryptValue(decrypted[field]);
    }
  }

  return decrypted as T;
}
