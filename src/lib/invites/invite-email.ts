import { escapeHtml, sendCustomEmail } from '@/lib/email-service';

const COMPANY = 'Top Tier Financial Solutions';

/**
 * Emails an invite link. The body is never stored (the email log keeps only recipient and subject), and the link is
 * never logged. Returns whether the provider accepted the message; a failure never fails the invite, because
 * staff can still copy the link.
 */
export async function sendInviteEmail(input: {
  to: string;
  kind: 'portal' | 'team';
  link: string;
  expiresAt: Date;
  clientId?: string;
}): Promise<boolean> {
  const subject = input.kind === 'portal'
    ? `Your ${COMPANY} client portal invitation`
    : `You're invited to join the ${COMPANY} team workspace`;
  const intro = input.kind === 'portal'
    ? 'We have set up your secure client portal. Use the link below to create your password and sign in.'
    : 'You have been invited to the team workspace. Use the link below to create your account.';
  const expires = input.expiresAt.toUTCString();
  const link = escapeHtml(input.link);
  const html = `<p>${escapeHtml(intro)}</p>
<p><a href="${link}">Accept your invitation</a></p>
<p>This link works once and expires on ${escapeHtml(expires)}. If you did not expect it, ignore this email.</p>`;
  const text = `${intro}\n\n${input.link}\n\nThis link works once and expires on ${expires}. If you did not expect it, ignore this email.`;
  try {
    const result = await sendCustomEmail(input.to, subject, html, { clientId: input.clientId, text, metadata: { kind: `${input.kind}_invite` } });
    return result.success;
  } catch {
    return false;
  }
}
