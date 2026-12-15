/**
 * Pure rules for Portal Invites and Team Invites (ADR 0010). No DB access: stores load the facts and call these.
 */

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type InviteState = 'open' | 'used' | 'revoked' | 'expired';

export interface InviteTimestamps {
  usedAt: Date | null;
  revokedAt: Date | null;
  expiresAt: Date;
}

/** Used wins over revoked and expired, so a replayed link always answers 409. */
export function inviteState(invite: InviteTimestamps, now: Date): InviteState {
  if (invite.usedAt) return 'used';
  if (invite.revokedAt) return 'revoked';
  if (invite.expiresAt.getTime() <= now.getTime()) return 'expired';
  return 'open';
}

export type InviteRefusalCode =
  | 'INVITE_INVALID'
  | 'INVITE_EXPIRED'
  | 'INVITE_REVOKED'
  | 'INVITE_USED'
  | 'CLIENT_ALREADY_LINKED'
  | 'EMAIL_ALREADY_REGISTERED';

export type InviteDecision =
  | { ok: true }
  | { ok: false; status: 400 | 409; code: InviteRefusalCode; message: string };

const REFUSALS: Record<InviteRefusalCode, { status: 400 | 409; message: string }> = {
  INVITE_INVALID: { status: 400, message: 'This invite link is not valid. Ask us for a new one.' },
  INVITE_EXPIRED: { status: 400, message: 'This invite link has expired. Ask us for a new one.' },
  INVITE_REVOKED: { status: 400, message: 'This invite link is no longer active. Ask us for a new one.' },
  INVITE_USED: { status: 409, message: 'This invite link was already used. Sign in instead.' },
  CLIENT_ALREADY_LINKED: { status: 409, message: 'This client file already has a portal account. Sign in instead.' },
  EMAIL_ALREADY_REGISTERED: { status: 409, message: 'An account already uses this email. Sign in instead, or contact us.' },
};

export function refuse(code: InviteRefusalCode): Extract<InviteDecision, { ok: false }> {
  return { ok: false, code, ...REFUSALS[code] };
}

function refusalForState(state: InviteState): InviteDecision | null {
  if (state === 'used') return refuse('INVITE_USED');
  if (state === 'revoked') return refuse('INVITE_REVOKED');
  if (state === 'expired') return refuse('INVITE_EXPIRED');
  return null;
}

const normalizeEmail = (email: string) => email.trim().toLowerCase();

export function decidePortalInviteAcceptance(facts: {
  invite: (InviteTimestamps & { email: string }) | null;
  client: { userId: string | null; archivedAt: Date | null; email: string } | null;
  emailRegistered: boolean;
  now: Date;
}): InviteDecision {
  if (!facts.invite || !facts.client) return refuse('INVITE_INVALID');
  const closed = refusalForState(inviteState(facts.invite, facts.now));
  if (closed) return closed;
  // An archived client file is closed; an invite issued before the archive no longer opens it.
  if (facts.client.archivedAt) return refuse('INVITE_REVOKED');
  // The invite is bound to the email it was issued for. If staff changed the client's email since, it is void.
  if (normalizeEmail(facts.client.email) !== normalizeEmail(facts.invite.email)) return refuse('INVITE_REVOKED');
  if (facts.client.userId) return refuse('CLIENT_ALREADY_LINKED');
  if (facts.emailRegistered) return refuse('EMAIL_ALREADY_REGISTERED');
  return { ok: true };
}

export const INVITABLE_TEAM_ROLES = ['staff', 'admin'] as const;
export type InvitableTeamRole = (typeof INVITABLE_TEAM_ROLES)[number];

export function isInvitableTeamRole(role: unknown): role is InvitableTeamRole {
  return role === 'staff' || role === 'admin';
}

export function decideTeamInviteAcceptance(facts: {
  invite: (InviteTimestamps & { role: string }) | null;
  emailRegistered: boolean;
  now: Date;
}): InviteDecision {
  if (!facts.invite || !isInvitableTeamRole(facts.invite.role)) return refuse('INVITE_INVALID');
  const closed = refusalForState(inviteState(facts.invite, facts.now));
  if (closed) return closed;
  if (facts.emailRegistered) return refuse('EMAIL_ALREADY_REGISTERED');
  return { ok: true };
}

const ROLE_RANK: Record<string, number> = { staff: 1, admin: 2, super_admin: 3 };

/** Only staff or admin can be invited, and never above the inviter's own role. */
export function canInviteTeamRole(inviterRole: string | null | undefined, role: string): boolean {
  if (!isInvitableTeamRole(role)) return false;
  const inviterRank = inviterRole ? ROLE_RANK[inviterRole] ?? 0 : 0;
  return inviterRank > 0 && ROLE_RANK[role] <= inviterRank;
}
