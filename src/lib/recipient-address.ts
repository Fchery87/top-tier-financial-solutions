import { findCreditorAddress, normalizeCreditorName } from '@/lib/creditor-address-store';
import { isCompleteRecipientAddress, type RecipientAddress } from '@/lib/non-bureau-dispute';

export const RECIPIENT_ADDRESS_REQUIRED_BODY = {
  error: 'A complete recipient street, city, state, and ZIP is required',
  code: 'RECIPIENT_ADDRESS_REQUIRED',
} as const;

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
    const inlineName = input.inline.normalizedName?.trim();
    if (!inlineName || normalizeCreditorName(inlineName) === wanted) return input.inline;
  }
  if (!wanted) return null;
  const found = await findCreditorAddress(input.name, input.entityType);
  return isCompleteRecipientAddress(found) ? found : null;
}

/** Whether a letter to this recipient needs a mailing address: anyone but a bureau or the CFPB. */
export function recipientNeedsAddress(recipient: string | null | undefined): boolean {
  return Boolean(recipient) && recipient !== 'bureau' && recipient !== 'cfpb';
}
