/** A stored personal-information value that cannot be decrypted is never put in a letter; the caller gets this instead. */
export const PERSONAL_INFO_UNREADABLE_BODY = {
  error: 'The stored personal information could not be read; re-enter it before generating this letter',
  code: 'PERSONAL_INFO_UNREADABLE',
} as const;
