import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { inquiryDisputes, personalInfoDisputes } from '@/db/schema';
import { decryptPersonalInfoDisputeData, readableCreditorName, readableDecryptedValue } from '@/lib/db-encryption';
import { getSecondaryBureau } from '@/lib/secondary-bureaus';

/** The name a personal-information dispute carries where a creditor name would go. */
export const PERSONAL_INFORMATION_NAME = 'Personal Information';

/** What a letter states about a dispute item that is not a tradeline. */
export type TypedSubject = {
  creditorName: string;
  itemType: string;
  disputedValue?: string;
  dateReported?: Date | null;
};

/**
 * Loads a personal-information, inquiry or secondary-bureau item of this client. 'not_found' for a
 * missing row or another client's id; 'unreadable' when the stored value cannot be decrypted.
 */
export async function loadTypedSubject(
  clientId: string,
  kind: 'personal_info' | 'inquiry' | 'secondary_bureau',
  itemId: string,
): Promise<TypedSubject | 'not_found' | 'unreadable'> {
  if (kind === 'secondary_bureau') {
    const agency = getSecondaryBureau(itemId);
    return agency ? { creditorName: agency.name, itemType: 'secondary_bureau' } : 'not_found';
  }
  if (kind === 'personal_info') {
    const [row] = await db.select().from(personalInfoDisputes)
      .where(and(eq(personalInfoDisputes.clientId, clientId), eq(personalInfoDisputes.id, itemId))).limit(1);
    if (!row) return 'not_found';
    const personal = decryptPersonalInfoDisputeData(row);
    const value = readableDecryptedValue(personal.value);
    return value ? { creditorName: PERSONAL_INFORMATION_NAME, itemType: personal.type, disputedValue: value } : 'unreadable';
  }
  const [row] = await db.select().from(inquiryDisputes)
    .where(and(eq(inquiryDisputes.clientId, clientId), eq(inquiryDisputes.id, itemId))).limit(1);
  if (!row) return 'not_found';
  const creditorName = readableCreditorName(row.creditorName);
  return creditorName ? { creditorName, itemType: row.inquiryType || 'inquiry', dateReported: row.inquiryDate } : 'unreadable';
}
