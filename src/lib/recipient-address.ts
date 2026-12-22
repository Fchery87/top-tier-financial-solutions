import { findCreditorAddress, normalizeCreditorName } from '@/lib/creditor-address-store';
import { isCompleteRecipientAddress, type RecipientAddress } from '@/lib/non-bureau-dispute';

export const recipientAddressRequired = (creditorName: string) => ({
  error: `No complete mailing address is saved for ${creditorName || 'this creditor'}. Add it in Settings > Creditor Addresses.`,
  code: 'RECIPIENT_ADDRESS_REQUIRED',
});

/**
 * The mailing address for one recipient. A request-supplied (inline) address is used only when it is for this
 * recipient: one that names a different creditor is ignored, so a request that covers several creditors can never
 * send creditor B's letter to creditor A's street. Otherwise the address book is searched by the recipient's name.
 * Null when nothing complete resolves.
 */
export async function resolveRecipientAddress(input: {
  name: string;
  entityType: 'furnisher' | 'collector';
  inline?: unknown;
}): Promise<RecipientAddress | null> {
  const wanted = normalizeCreditorName(input.name);
  if (isCompleteRecipientAddress(input.inline)) {
    // An address must say whose it is: one with no name cannot be shown to belong to this recipient.
    // The request is untrusted: a name that is not a string is no name, and the saved address is used instead.
    const inlineName: unknown = input.inline.normalizedName;
    if (typeof inlineName === 'string' && inlineName.trim() && normalizeCreditorName(inlineName) === wanted) return input.inline;
  }
  if (!wanted) return null;
  const found = await findCreditorAddress(input.name, input.entityType);
  return isCompleteRecipientAddress(found) ? found : null;
}

/** True when a request names a recipient that is not the item's own creditor (it must not redirect the letter). */
export function recipientNameMismatch(requested: unknown, itemCreditor: string): boolean {
  if (typeof requested !== 'string' || !requested.trim()) return false;
  return normalizeCreditorName(requested) !== normalizeCreditorName(itemCreditor);
}

export const RECIPIENT_NAME_MISMATCH_BODY = {
  error: 'The recipient name does not match the item\'s creditor',
  code: 'RECIPIENT_NAME_MISMATCH',
} as const;

/** Whether a letter to this recipient needs a mailing address: anyone but a bureau or the CFPB. */
export function recipientNeedsAddress(recipient: string | null | undefined): boolean {
  return Boolean(recipient) && recipient !== 'bureau' && recipient !== 'cfpb';
}
