/** A stored account number that cannot be decrypted is never left out of a letter; the caller gets this instead. */
export const ACCOUNT_NUMBER_UNREADABLE_BODY = {
  error: 'The saved account number for this item could not be read, so no letter was written. Import the credit report again, or ask an administrator to repair the record.',
  code: 'ACCOUNT_NUMBER_UNREADABLE',
} as const;

/** Raised instead of answering "no account number", so a letter path cannot mistake an unreadable number for a missing one. */
export class AccountNumberUnreadableError extends Error {
  constructor() {
    super('Unreadable account number.');
    this.name = 'AccountNumberUnreadableError';
  }
}
