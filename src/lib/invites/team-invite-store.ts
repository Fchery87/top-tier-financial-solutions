import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, isNull, not } from 'drizzle-orm';
import { db } from '@/db/client';
import { teamInvites, user } from '@/db/schema';
import { recordAdminActivity } from '@/lib/admin-activity';
import { uniqueViolationConstraint } from '@/lib/unique-violation';
import { hashCredentialPassword, insertCredentialUser, isEmailRegistered } from './credential-account';
import { INVITE_TTL_MS, decideTeamInviteAcceptance, decideTeamInviteCreator, inviteState, isRetryableTransactionError, refusalForFailedClaim, refuse, type InvitableTeamRole, type InviteDecision, type InviteRefusalCode, type InviteState } from './rules';
import { generateInviteToken, hashInviteToken, isWellFormedInviteToken } from './tokens';

export type IssueTeamInviteResult =
  | { ok: true; inviteId: string; token: string; email: string; role: InvitableTeamRole; expiresAt: Date }
  | { ok: false; status: 409; code: 'EMAIL_ALREADY_REGISTERED' | 'INVITE_CONFLICT'; message: string };

/**
 * Issues a 7-day single-use Team Invite. Any open invite for the same email is revoked first (Resend). The caller
 * has already checked `team:manage` and `canInviteTeamRole`.
 */
export async function issueTeamInvite(input: { email: string; role: InvitableTeamRole; actorUserId: string; now: Date }): Promise<IssueTeamInviteResult> {
  const email = input.email.trim().toLowerCase();
  const { token, tokenHash } = generateInviteToken();
  const expiresAt = new Date(input.now.getTime() + INVITE_TTL_MS);
  const inviteId = randomUUID();
  try {
    return await db.transaction(async (tx) => {
      if (await isEmailRegistered(tx, email)) {
        return { ok: false as const, status: 409 as const, code: 'EMAIL_ALREADY_REGISTERED' as const, message: 'An account already uses this email. Change its role from the team list instead.' };
      }
      await tx
        .update(teamInvites)
        .set({ revokedAt: input.now, updatedAt: input.now })
        .where(and(eq(teamInvites.email, email), isNull(teamInvites.usedAt), isNull(teamInvites.revokedAt)));
      await tx.insert(teamInvites).values({ id: inviteId, email, role: input.role, tokenHash, expiresAt, createdById: input.actorUserId, createdAt: input.now, updatedAt: input.now });
      await recordAdminActivity(tx, {
        actorUserId: input.actorUserId,
        action: 'team_invite.issued',
        subjectType: 'user_role',
        subjectId: inviteId,
        metadata: { role: input.role },
      });
      return { ok: true as const, inviteId, token, email, role: input.role, expiresAt };
    });
  } catch (error) {
    if (uniqueViolationConstraint(error) === 'team_invites_one_open_per_email') {
      return { ok: false, status: 409, code: 'INVITE_CONFLICT', message: 'Another invite was issued at the same time. Refresh and try again.' };
    }
    throw error;
  }
}

export async function revokeTeamInvite(input: { inviteId: string; actorUserId: string; now: Date }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const revoked = await tx
      .update(teamInvites)
      .set({ revokedAt: input.now, updatedAt: input.now })
      .where(and(eq(teamInvites.id, input.inviteId), isNull(teamInvites.usedAt), isNull(teamInvites.revokedAt)))
      .returning({ id: teamInvites.id });
    if (!revoked.length) return false;
    await recordAdminActivity(tx, {
      actorUserId: input.actorUserId,
      action: 'team_invite.revoked',
      subjectType: 'user_role',
      subjectId: input.inviteId,
    });
    return true;
  });
}

export interface TeamInviteView {
  id: string;
  email: string;
  role: string;
  state: InviteState;
  createdAt: Date;
  expiresAt: Date;
}

const CLOSED_HISTORY_LIMIT = 50;

/**
 * Pending invites are always listed in full (they can still be redeemed, so staff must be able to revoke every one);
 * only closed history (used, revoked, expired) is capped.
 */
export async function listTeamInvites(now: Date): Promise<TeamInviteView[]> {
  const columns = { id: teamInvites.id, email: teamInvites.email, role: teamInvites.role, createdAt: teamInvites.createdAt, expiresAt: teamInvites.expiresAt, usedAt: teamInvites.usedAt, revokedAt: teamInvites.revokedAt };
  const pending = and(isNull(teamInvites.usedAt), isNull(teamInvites.revokedAt), gt(teamInvites.expiresAt, now));
  const open = await db.select(columns).from(teamInvites).where(pending).orderBy(desc(teamInvites.createdAt));
  const closed = await db.select(columns).from(teamInvites).where(not(pending!)).orderBy(desc(teamInvites.createdAt)).limit(CLOSED_HISTORY_LIMIT);
  return [...open, ...closed]
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .map(({ usedAt, revokedAt, ...row }) => ({ ...row, state: inviteState({ usedAt, revokedAt, expiresAt: row.expiresAt }, now) }));
}

class AcceptRefused extends Error {
  constructor(readonly code: InviteRefusalCode) {
    super(code);
  }
}

/** Redeems a Team Invite: creates the account with the invited email and role and marks the invite used, atomically. */
export async function acceptTeamInvite(input: { token: string; name: string; password: string; now: Date }): Promise<InviteDecision & { email?: string }> {
  if (!isWellFormedInviteToken(input.token)) return refuse('INVITE_INVALID');
  const [invite] = await db
    .select({ id: teamInvites.id, email: teamInvites.email, role: teamInvites.role, createdById: teamInvites.createdById, expiresAt: teamInvites.expiresAt, usedAt: teamInvites.usedAt, revokedAt: teamInvites.revokedAt })
    .from(teamInvites)
    .where(eq(teamInvites.tokenHash, hashInviteToken(input.token)))
    .limit(1);
  const emailRegistered = invite ? await isEmailRegistered(db, invite.email) : false;
  const decision = decideTeamInviteAcceptance({ invite: invite ?? null, emailRegistered, now: input.now });
  if (!decision.ok) return decision;
  const role = invite.role as InvitableTeamRole;
  const passwordHash = await hashCredentialPassword(input.password);

  try {
    await db.transaction(async (tx) => {
      // An invite is only as good as its issuer: re-check the issuer's current standing before claiming. The row is
      // locked FOR SHARE so a concurrent demotion or ban waits for this redemption (issue and revoke never lock
      // user rows, so this adds no lock-order cycle).
      const [creator] = invite.createdById
        ? await tx
            .select({ role: user.role, banned: user.banned })
            .from(user)
            .where(eq(user.id, invite.createdById))
            .limit(1)
            .for('share')
        : [];
      const creatorDecision = decideTeamInviteCreator(creator, role);
      if (!creatorDecision.ok) throw new AcceptRefused(creatorDecision.code);
      const claimed = await tx
        .update(teamInvites)
        .set({ usedAt: input.now, updatedAt: input.now })
        .where(and(eq(teamInvites.id, invite.id), isNull(teamInvites.usedAt), isNull(teamInvites.revokedAt), gt(teamInvites.expiresAt, input.now)))
        .returning({ id: teamInvites.id });
      if (!claimed.length) {
        const [current] = await tx
          .select({ expiresAt: teamInvites.expiresAt, usedAt: teamInvites.usedAt, revokedAt: teamInvites.revokedAt })
          .from(teamInvites)
          .where(eq(teamInvites.id, invite.id))
          .limit(1);
        throw new AcceptRefused(refusalForFailedClaim(current, input.now).code);
      }
      const userId = await insertCredentialUser(tx, { email: invite.email, name: input.name, role, passwordHash, now: input.now });
      await tx.update(teamInvites).set({ usedByUserId: userId, updatedAt: input.now }).where(eq(teamInvites.id, invite.id));
      await recordAdminActivity(tx, {
        actorUserId: userId,
        action: 'team_invite.accepted',
        subjectType: 'user_role',
        subjectId: userId,
        metadata: { inviteId: invite.id, role },
      });
    });
  } catch (error) {
    if (error instanceof AcceptRefused) return refuse(error.code);
    if (uniqueViolationConstraint(error) === 'user_email_unique') return refuse('EMAIL_ALREADY_REGISTERED');
    if (isRetryableTransactionError(error)) return refuse('INVITE_RETRY');
    throw error;
  }
  return { ok: true, email: invite.email };
}
