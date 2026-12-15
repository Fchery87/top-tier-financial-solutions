import { createHash, randomBytes } from 'node:crypto';

/**
 * Invite tokens: 32 random bytes, base64url (43 characters). Only the SHA-256 hash is stored; lookups hash the
 * presented token and match the hash, so the database never holds a usable token. Never log a token or a link.
 */
export function generateInviteToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: hashInviteToken(token) };
}

export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export function isWellFormedInviteToken(token: string): boolean {
  return TOKEN_SHAPE.test(token);
}

function appBaseUrl(): string {
  const configured = process.env.BETTER_AUTH_BASE_URL || process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
  return configured.replace(/\/+$/, '');
}

/**
 * The link sent to the invitee. The token sits in the URL fragment, which browsers never send to the server and
 * never put in a Referer header, so it stays out of access logs.
 */
export function inviteLink(kind: 'portal' | 'team', token: string): string {
  return `${appBaseUrl()}/invite/${kind}#${token}`;
}
