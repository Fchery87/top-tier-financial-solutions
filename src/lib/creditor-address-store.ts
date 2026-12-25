import { and, asc, eq, ilike } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { db } from '@/db/client';
import { creditorAddresses } from '@/db/schema';
import type { CreditorAddress } from '@/lib/non-bureau-dispute';
import { normalizeCreditorName } from '@/lib/creditor-name';
import { classifyCiphertextValue, decrypt, encrypt } from '@/lib/encryption';
import { logServerEvent } from '@/lib/server-logger';

export { normalizeCreditorName };

/** Thrown when an address for the same name and entity type already exists (unique index). */
export class DuplicateCreditorAddressError extends Error {
  readonly code = 'CREDITOR_ADDRESS_DUPLICATE';
  constructor() {
    super('An address for this name and entity type already exists');
    this.name = 'DuplicateCreditorAddressError';
  }
}

function isUniqueViolation(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && typeof current === 'object' && depth < 4; depth += 1) {
    if ((current as { code?: unknown }).code === '23505') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * The plain street, or an empty placeholder when the stored value cannot be decrypted: the ciphertext is never
 * returned, and an empty street makes the address incomplete so a letter is refused until staff re-enter it.
 */
function decryptStreet(value: string, id: string): string {
  const classification = classifyCiphertextValue(value);
  if (classification === 'plain') return value;
  if (classification === 'ciphertext') {
    try {
      const plain = decrypt(value);
      if (plain) return plain;
    } catch {
      // Falls through to the warning below.
    }
  }
  logServerEvent({ level: 'warn', event: 'server.lib.creditor_address.decrypt_failed', resourceType: 'creditor_address', resourceId: id });
  return '';
}

/** Escapes LIKE wildcards so a search for `50%` or `a_b` matches those characters literally. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, character => `\\${character}`);
}

export async function listCreditorAddresses(search?: string) {
  const rows = await db
    .select()
    .from(creditorAddresses)
    .where(search?.trim() ? ilike(creditorAddresses.normalizedName, `%${escapeLikePattern(search.trim())}%`) : undefined)
    .orderBy(asc(creditorAddresses.normalizedName));
  return rows.map(row => ({ ...row, street: decryptStreet(row.street, row.id) }));
}

export async function findCreditorAddress(name: string, entityType?: CreditorAddress['entityType']) {
  const normalizedName = normalizeCreditorName(name);
  const rows = await db
    .select()
    .from(creditorAddresses)
    .where(and(
      eq(creditorAddresses.normalizedName, normalizedName),
      entityType ? eq(creditorAddresses.entityType, entityType) : undefined,
    ))
    .limit(1);
  return rows[0] ? { ...rows[0], street: decryptStreet(rows[0].street, rows[0].id) } : null;
}

export async function createCreditorAddress(input: CreditorAddress) {
  try {
    const [row] = await db
      .insert(creditorAddresses)
      .values({
        id: randomUUID(),
        ...input,
        street: encrypt(input.street) || input.street,
        normalizedName: normalizeCreditorName(input.normalizedName),
      })
      .returning();
    return row ? { ...row, street: input.street } : row;
  } catch (error) {
    if (isUniqueViolation(error)) throw new DuplicateCreditorAddressError();
    throw error;
  }
}

export async function updateCreditorAddress(id: string, input: CreditorAddress) {
  try {
    const [row] = await db
      .update(creditorAddresses)
      .set({
        ...input,
        street: encrypt(input.street) || input.street,
        normalizedName: normalizeCreditorName(input.normalizedName),
        updatedAt: new Date(),
      })
      .where(eq(creditorAddresses.id, id))
      .returning();
    return row ? { ...row, street: input.street } : null;
  } catch (error) {
    if (isUniqueViolation(error)) throw new DuplicateCreditorAddressError();
    throw error;
  }
}
