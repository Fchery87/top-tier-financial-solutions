/** Messages for the `?error=` codes other pages redirect to the sign-in page with. Unknown codes show nothing. */
const SIGN_IN_NOTICES: Record<string, string> = {
  account_suspended: 'Your account is suspended. Contact the firm for help.',
};

export function signInNotice(error: string | string[] | undefined): string {
  return typeof error === 'string' ? SIGN_IN_NOTICES[error] ?? '' : '';
}
