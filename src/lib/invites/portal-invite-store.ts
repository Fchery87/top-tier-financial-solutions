import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { clients, portalInvites } from '@/db/schema';
import { recordAdminActivity } from '@/lib/admin-activity';
import { uniqueViolationConstraint } from '@/lib/unique-violation';
import { hashCredentialPassword, insertCredentialUser, isEmailRegistered, portalDisplayName } from './credential-account';
import { INVITE_TTL_MS, decidePortalInviteAcceptance, inviteState, isRetryableTransactionError, refusalForFailedClaim, refuse, type InviteDecision, type InviteRefusalCode, type InviteState } from './rules';
import { generateInviteToken, hashInviteToken, isWellFormedInviteToken } from './tokens';

export type IssuePortalInviteResult =
  | { ok: true; inviteId: string; token: string; email: string; expiresAt: Date }
  | { ok: false; status: 404 | 409; code: 'CLIENT_NOT_FOUND' | 'CLIENT_ARCHIVED' | 'CLIENT_ALREADY_LINKED' | 'EMAIL_ALREADY_REGISTERED' | 'INVITE_CONFLICT'; message: string };

const ISSUE_REFUSALS = {
  CLIENT_NOT_FOUND: { status: 404, message: 'Client not found' },
  CLIENT_ARCHIVED: { status: 409, message: 'This client is archived. Restore it before inviting it to the portal.' },
  CLIENT_ALREADY_LINKED: { status: 409, message: 'This client already has a portal account.' },
  EMAIL_ALREADY_REGISTERED: { status: 409, message: "Another account already uses this client's email. Change the client's email or contact support." },
  INVITE_CONFLICT: { status: 409, message: 'Another invite was issued at the same time. Refresh and try again.' },
} as const;

function issueRefusal(code: keyof typeof ISSUE_REFUSALS): Extract<IssuePortalInviteResult, { ok: false }> {
  return { ok: false, code, ...ISSUE_REFUSALS[code] };
}

/**
 * Issues a 7-day single-use Portal Invite for the client's current email, revoking any open invite (Resend).
 * The raw token is returned once for the link and never stored.
 */
export async function issuePortalInvite(input: { clientId: string; actorUserId: string; now: Date }): Promise<IssuePortalInviteResult> {
  const { token, tokenHash } = generateInviteToken();
  const expiresAt = new Date(input.now.getTime() + INVITE_TTL_MS);
  const inviteId = randomUUID();
  try {
    return await db.transaction(async (tx) => {
      // Locking the client serializes concurrent issues and a concurrent accept for the same client.
      const [client] = await tx
        .select({ id: clients.id, email: clients.email, userId: clients.userId, archivedAt: clients.archivedAt })
        .from(clients)
        .where(eq(clients.id, input.clientId))
        .limit(1)
        .for('update');
      if (!client) return issueRefusal('CLIENT_NOT_FOUND');
      if (client.archivedAt) return issueRefusal('CLIENT_ARCHIVED');
      if (client.userId) return issueRefusal('CLIENT_ALREADY_LINKED');
      const email = client.email.trim().toLowerCase();
      if (await isEmailRegistered(tx, email)) return issueRefusal('EMAIL_ALREADY_REGISTERED');

      await tx
        .update(portalInvites)
        .set({ revokedAt: input.now, updatedAt: input.now })
        .where(and(eq(portalInvites.clientId, input.clientId), isNull(portalInvites.usedAt), isNull(portalInvites.revokedAt)));
      await tx.insert(portalInvites).values({
        id: inviteId,
        clientId: input.clientId,
        email,
        tokenHash,
        expiresAt,
        createdById: input.actorUserId,
        createdAt: input.now,
        updatedAt: input.now,
      });
      await recordAdminActivity(tx, {
        actorUserId: input.actorUserId,
        action: 'portal_invite.issued',
        subjectType: 'client_record',
        subjectId: input.clientId,
        metadata: { inviteId },
      });
      return { ok: true as const, inviteId, token, email, expiresAt };
    });
  } catch (error) {
    if (uniqueViolationConstraint(error) === 'portal_invites_one_open_per_client') return issueRefusal('INVITE_CONFLICT');
    throw error;
  }
}

/** Revokes the client's open invite, if any. Returns how many were revoked (0 or 1). */
export async function revokePortalInvites(input: { clientId: string; actorUserId: string; now: Date }): Promise<number> {
  return db.transaction(async (tx) => {
    const revoked = await tx
      .update(portalInvites)
      .set({ revokedAt: input.now, updatedAt: input.now })
      .where(and(eq(portalInvites.clientId, input.clientId), isNull(portalInvites.usedAt), isNull(portalInvites.revokedAt)))
      .returning({ id: portalInvites.id });
    if (revoked.length) {
      await recordAdminActivity(tx, {
        actorUserId: input.actorUserId,
        action: 'portal_invite.revoked',
        subjectType: 'client_record',
        subjectId: input.clientId,
        metadata: { inviteIds: revoked.map((row) => row.id) },
      });
    }
    return revoked.length;
  });
}

export interface PortalAccessView {
  linked: boolean;
  archived: boolean;
  invites: Array<{ id: string; state: InviteState; createdAt: Date; expiresAt: Date; usedAt: Date | null; revokedAt: Date | null }>;
}

/** Portal access for the workspace: whether an account is linked and the recent invites. No email, no token. */
export async function loadPortalAccess(clientId: string, now: Date): Promise<PortalAccessView | null> {
  const [client] = await db
    .select({ userId: clients.userId, archivedAt: clients.archivedAt })
    .from(clients)
    .where(eq(clients.id, clientId))
    .limit(1);
  if (!client) return null;
  const rows = await db
    .select({ id: portalInvites.id, createdAt: portalInvites.createdAt, expiresAt: portalInvites.expiresAt, usedAt: portalInvites.usedAt, revokedAt: portalInvites.revokedAt })
    .from(portalInvites)
    .where(eq(portalInvites.clientId, clientId))
    .orderBy(desc(portalInvites.createdAt))
    .limit(10);
  return {
    linked: Boolean(client.userId),
    archived: Boolean(client.archivedAt),
    invites: rows.map((row) => ({ ...row, state: inviteState(row, now) })),
  };
}

class AcceptRefused extends Error {
  constructor(readonly code: InviteRefusalCode) {
    super(code);
  }
}

export type AcceptPortalInviteResult = InviteDecision & { email?: string };

/**
 * Redeems a Portal Invite: creates the client's account with the invite's email, links `clients.user_id` and marks
 * the invite used, all in one transaction. Every refusal happens before any write, and the claim, the user and the
 * link are conditional, so a race (a second redemption, a concurrent link) rolls the whole thing back.
 */
export async function acceptPortalInvite(input: { token: string; password: string; now: Date }): Promise<AcceptPortalInviteResult> {
  if (!isWellFormedInviteToken(input.token)) return refuse('INVITE_INVALID');
  const tokenHash = hashInviteToken(input.token);
  const [invite] = await db
    .select({ id: portalInvites.id, clientId: portalInvites.clientId, email: portalInvites.email, expiresAt: portalInvites.expiresAt, usedAt: portalInvites.usedAt, revokedAt: portalInvites.revokedAt })
    .from(portalInvites)
    .where(eq(portalInvites.tokenHash, tokenHash))
    .limit(1);
  const [client] = invite
    ? await db
        .select({ id: clients.id, email: clients.email, userId: clients.userId, archivedAt: clients.archivedAt, })
        .from(clients)
        .where(eq(clients.id, invite.clientId))
        .limit(1)
    : [];
  const emailRegistered = invite ? await isEmailRegistered(db, invite.email) : false;
  const decision = decidePortalInviteAcceptance({ invite: invite ?? null, client: client ?? null, emailRegistered, now: input.now });
  if (!decision.ok) return decision;

  // The legal name is encrypted PII on the client record; never copy it into the plaintext user row.
  const name = portalDisplayName(invite.email);
  const passwordHash = await hashCredentialPassword(input.password);

  try {
    await db.transaction(async (tx) => {
      // Same lock order as issuePortalInvite (client first, then invite) so the two can never deadlock.
      const [locked] = await tx
        .select({ id: clients.id, email: clients.email, userId: clients.userId, archivedAt: clients.archivedAt })
        .from(clients)
        .where(eq(clients.id, invite.clientId))
        .limit(1)
        .for('update');
      // Re-decide under the lock: staff may have changed the email or archived the client since the precheck.
      if (!locked || locked.archivedAt || locked.email.trim().toLowerCase() !== invite.email) throw new AcceptRefused('INVITE_REVOKED');
      if (locked.userId) throw new AcceptRefused('CLIENT_ALREADY_LINKED');
      const claimed = await tx
        .update(portalInvites)
        .set({ usedAt: input.now, updatedAt: input.now })
        .where(and(
          eq(portalInvites.id, invite.id),
          isNull(portalInvites.usedAt),
          isNull(portalInvites.revokedAt),
          gt(portalInvites.expiresAt, input.now),
        ))
        .returning({ id: portalInvites.id });
      if (!claimed.length) {
        const [current] = await tx
          .select({ expiresAt: portalInvites.expiresAt, usedAt: portalInvites.usedAt, revokedAt: portalInvites.revokedAt })
          .from(portalInvites)
          .where(eq(portalInvites.id, invite.id))
          .limit(1);
        throw new AcceptRefused(refusalForFailedClaim(current, input.now).code);
      }

      const userId = await insertCredentialUser(tx, { email: invite.email, name, role: 'user', passwordHash, now: input.now });
      await tx.update(portalInvites).set({ usedByUserId: userId, updatedAt: input.now }).where(eq(portalInvites.id, invite.id));

      const linked = await tx
        .update(clients)
        .set({ userId, updatedAt: input.now })
        .where(and(
          eq(clients.id, invite.clientId),
          isNull(clients.userId),
          isNull(clients.archivedAt),
          sql`lower(${clients.email}) = ${invite.email}`,
        ))
        .returning({ id: clients.id });
      if (!linked.length) throw new AcceptRefused('CLIENT_ALREADY_LINKED');
      await recordAdminActivity(tx, {
        actorUserId: userId,
        action: 'portal_invite.accepted',
        subjectType: 'client_record',
        subjectId: invite.clientId,
        metadata: { inviteId: invite.id },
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
