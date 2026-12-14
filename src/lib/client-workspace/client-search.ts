import { DECRYPTION_FAILED } from '@/lib/db-encryption';

/**
 * Client search over DECRYPTED values. Names and phone are encrypted at rest (random IV), so SQL cannot match them;
 * the store decrypts a bounded candidate set on the server and filters with these pure rules. Nothing here logs.
 */
export interface SearchableClient {
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string | null;
}

/** The fewest digits a query needs before it is matched against phone numbers. */
export const MIN_PHONE_QUERY_DIGITS = 3;
const PHONE_QUERY = /^[\d\s()+.-]+$/;

export function phoneDigits(value: string | null | undefined): string {
  return (value ?? '').replace(/\D/g, '');
}

function usable(value: string | null | undefined): string {
  return value && value !== DECRYPTION_FAILED ? value.toLowerCase() : '';
}

export function matchesClientSearch(client: SearchableClient, rawQuery: string): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;
  const first = usable(client.firstName);
  const last = usable(client.lastName);
  const fullName = [first, last].filter(Boolean).join(' ');
  if (first.includes(query) || last.includes(query) || fullName.includes(query)) return true;
  if (usable(client.email).includes(query)) return true;
  const digits = phoneDigits(query);
  if (PHONE_QUERY.test(query) && digits.length >= MIN_PHONE_QUERY_DIGITS) {
    const phone = client.phone === DECRYPTION_FAILED ? '' : phoneDigits(client.phone);
    return phone.includes(digits);
  }
  return false;
}

export function displayName(client: { firstName: string | null; lastName: string | null }): string {
  return [client.firstName, client.lastName].map((part) => (part ?? '').trim()).filter(Boolean).join(' ');
}

const collator = new Intl.Collator('en', { sensitivity: 'base' });

/** Decrypted display name, case-insensitive, with the id as a tiebreak so equal names keep a stable order. */
export function compareDisplayName(
  a: { id: string; firstName: string | null; lastName: string | null },
  b: { id: string; firstName: string | null; lastName: string | null },
): number {
  return collator.compare(displayName(a), displayName(b)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
