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

import { decrypt, encrypt, isCiphertextValue } from './encryption';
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
  ] as const,

  deletionCharges: ['creditorName'] as const,
  negativeItems: [
    'creditorName',
    'originalCreditor',
  ] as const,

  disputes: [
    'creditorName',
    'disputedFields',
  ] as const,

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

  if (!isCiphertextValue(value)) {
    return value;
  }

  try {
    return decrypt(value);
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

/**
 * Encrypt credit account data
 */
export function encryptCreditAccountData(data: Record<string, unknown>) {
  const encrypted = { ...data };

  for (const field of ENCRYPTED_FIELDS.creditAccounts) {
    if (field in encrypted && encrypted[field]) {
      encrypted[field] = encrypt(String(encrypted[field]));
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

export function encryptChargeCreditor(name: string): string {
  const ciphertext = encrypt(name);
  if (!ciphertext) throw new Error('Missing deletion charge creditor');
  return ciphertext;
}

/** Legacy charges contain plaintext. Refuse unreadable ciphertext rather than invoicing it. */
export function readableCharge<T extends { creditorName: string }>(charge: T): T {
  if (!charge.creditorName || !isCiphertextValue(charge.creditorName)) return charge;
  const creditorName = decrypt(charge.creditorName);
  if (!creditorName) throw new Error('Unreadable deletion charge creditor');
  return { ...charge, creditorName };
}

export function encryptNegativeItemData(data: Record<string, unknown>) {
  const encrypted = { ...data };

  for (const field of ENCRYPTED_FIELDS.negativeItems) {
    if (field in encrypted && encrypted[field]) {
      encrypted[field] = encrypt(String(encrypted[field]));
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
      encrypted[field] = encrypt(String(encrypted[field]));
    }
  }

  return encrypted;
}

/** A creditor-name column for a write (disputes, dispute outcomes, original creditors): encrypted once, ciphertext is kept. */
export function encryptCreditorName(value: string | null | undefined): string | null {
  if (!value) return null;
  return isCiphertextValue(value) ? value : encrypt(value);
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
  if (!isCiphertextValue(stored)) return stored;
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
