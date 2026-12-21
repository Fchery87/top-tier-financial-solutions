import { and, asc, eq, ilike } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { db } from '@/db/client';
import { creditorAddresses } from '@/db/schema';
import type { CreditorAddress } from '@/lib/non-bureau-dispute';
import { decrypt, encrypt, isCiphertextValue } from '@/lib/encryption';

function decryptStreet(value: string): string {
  return isCiphertextValue(value) ? (decrypt(value) || value) : value;
}

export async function listCreditorAddresses(search?: string) {
  const rows = await db
    .select()
    .from(creditorAddresses)
    .where(search?.trim() ? ilike(creditorAddresses.normalizedName, `%${search.trim()}%`) : undefined)
    .orderBy(asc(creditorAddresses.normalizedName));
  return rows.map(row => ({ ...row, street: decryptStreet(row.street) }));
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
  return rows[0] ? { ...rows[0], street: decryptStreet(rows[0].street) } : null;
}

export async function createCreditorAddress(input: CreditorAddress) {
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
}

export async function updateCreditorAddress(id: string, input: CreditorAddress) {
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
}

export function normalizeCreditorName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
}
