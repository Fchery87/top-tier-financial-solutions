import { randomUUID } from 'crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '@/db/client';
import { bankAuthorizations, paymentAttempts, paymentAuditLog, serviceEngagements } from '@/db/schema';
import { encrypt } from '@/lib/encryption';
import { AUTHORIZATION_VERSION, buildAuthorizationText } from '@/lib/payments/authorization-text';
import { isValidAccountNumber, isValidRoutingNumber } from '@/lib/payments/aba';
import { getPaymentsConfig } from '@/lib/payments/config';
import { notifyAuthorizationReceived, notifyAuthorizationRevoked } from '@/lib/payments/notices';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Fails the not-yet-deposited (pending) attempts made under these authorizations, in the caller's transaction,
 * with one audit row each. Submitted attempts are already at the bank and are left alone. Never logs bank numbers.
 */
async function failPendingAttempts(
  tx: Tx,
  input: { authorizationIds: string[]; reason: 'authorization revoked' | 'authorization superseded'; actorUserId: string | null; ipAddress: string | null; now: Date },
): Promise<void> {
  if (input.authorizationIds.length === 0) return;
  const failed = await tx
    .update(paymentAttempts)
    .set({ status: 'failed', failedReason: input.reason, updatedAt: input.now })
    .where(and(inArray(paymentAttempts.authorizationId, input.authorizationIds), eq(paymentAttempts.status, 'pending')))
    .returning({ id: paymentAttempts.id, invoiceId: paymentAttempts.invoiceId, clientId: paymentAttempts.clientId });
  for (const attempt of failed) {
    await tx.insert(paymentAuditLog).values({
      id: randomUUID(),
      clientId: attempt.clientId,
      invoiceId: attempt.invoiceId,
      action: 'payment_attempt_cancelled',
      details: JSON.stringify({ attempt_id: attempt.id, reason: input.reason }),
      performedById: input.actorUserId,
      ipAddress: input.ipAddress,
      createdAt: input.now,
    });
  }
}

export type CreateAuthorizationInput = {
  clientId: string;
  engagementId: string;
  routingNumber: string;
  accountNumber: string;
  accountType: 'checking' | 'savings';
  signerName: string;
  authorizationVersion: string;
  ipAddress: string | null;
  userAgent: string | null;
  now: Date;
};

export type CreateAuthorizationResult =
  | { result: 'created'; authorizationId: string; last4: string }
  | {
      result: 'rejected';
      code: 'INVALID_ROUTING' | 'INVALID_ACCOUNT' | 'SIGNATURE_REQUIRED' | 'STALE_AUTHORIZATION_VERSION' | 'NO_ACTIVE_ENGAGEMENT' | 'PAYMENTS_DISABLED';
      reason: string;
    };

function rejected(code: Extract<CreateAuthorizationResult, { result: 'rejected' }>['code'], reason: string): CreateAuthorizationResult {
  return { result: 'rejected', code, reason };
}

/** Called only from the client's own portal session. Staff never create or see full numbers. */
export async function createBankAuthorization(input: CreateAuthorizationInput): Promise<CreateAuthorizationResult> {
  if (!isValidRoutingNumber(input.routingNumber)) return rejected('INVALID_ROUTING', 'That routing number is not valid');
  if (!isValidAccountNumber(input.accountNumber)) return rejected('INVALID_ACCOUNT', 'Account numbers have 4 to 17 digits');
  if (!input.signerName.trim()) return rejected('SIGNATURE_REQUIRED', 'Type your full name to sign');
  if (input.authorizationVersion !== AUTHORIZATION_VERSION) {
    return rejected('STALE_AUTHORIZATION_VERSION', 'The authorization wording changed. Reload the page and review it again');
  }

  const config = await getPaymentsConfig();
  if (!config.enabled || !config.payeeName) return rejected('PAYMENTS_DISABLED', 'Bank payments are not available yet');

  const [engagement] = await db
    .select({ id: serviceEngagements.id })
    .from(serviceEngagements)
    .where(and(
      eq(serviceEngagements.id, input.engagementId),
      eq(serviceEngagements.clientId, input.clientId),
      eq(serviceEngagements.status, 'active'),
    ))
    .limit(1);
  if (!engagement) return rejected('NO_ACTIVE_ENGAGEMENT', 'No active service for this client');

  const last4 = input.accountNumber.slice(-4);
  const authorizationId = randomUUID();
  const text = buildAuthorizationText({ payeeName: config.payeeName, holdDays: config.holdDays });

  await db.transaction(async (tx) => {
    // The previous authorization stops working the moment the new one exists, and its undeposited drafts with it.
    const superseded = await tx
      .update(bankAuthorizations)
      .set({ status: 'superseded' })
      .where(and(eq(bankAuthorizations.serviceEngagementId, input.engagementId), eq(bankAuthorizations.status, 'active')))
      .returning({ id: bankAuthorizations.id });
    await failPendingAttempts(tx, {
      authorizationIds: superseded.map((row) => row.id),
      reason: 'authorization superseded',
      actorUserId: null,
      ipAddress: input.ipAddress,
      now: input.now,
    });

    await tx.insert(bankAuthorizations).values({
      id: authorizationId,
      clientId: input.clientId,
      serviceEngagementId: input.engagementId,
      routingNumber: input.routingNumber,
      accountNumberEncrypted: encrypt(input.accountNumber)!,
      last4,
      accountType: input.accountType,
      authorizationVersion: input.authorizationVersion,
      authorizationText: text,
      signerName: input.signerName.trim(),
      signedAt: input.now,
      signedIp: input.ipAddress,
      signedUserAgent: input.userAgent,
      status: 'active',
      createdAt: input.now,
    });

    await tx.insert(paymentAuditLog).values({
      id: randomUUID(),
      clientId: input.clientId,
      invoiceId: null,
      action: 'bank_authorization_created',
      details: JSON.stringify({ authorization_id: authorizationId, engagement_id: input.engagementId, last4, account_type: input.accountType, version: input.authorizationVersion }),
      performedById: null,
      ipAddress: input.ipAddress,
      createdAt: input.now,
    });
  });

  await notifyAuthorizationReceived(input.clientId, last4);
  return { result: 'created', authorizationId, last4 };
}

export type RevokeAuthorizationInput = {
  authorizationId: string;
  clientId: string;
  by: 'client' | 'staff' | 'system';
  reason: string;
  actorUserId: string | null;
  ipAddress: string | null;
  now: Date;
};
export type RevokeAuthorizationResult = { result: 'revoked' } | { result: 'not_active' };

/** Blocks new attempts at once and fails its pending (undeposited) attempts. An attempt already submitted is not cancelled. */
export async function revokeBankAuthorization(input: RevokeAuthorizationInput): Promise<RevokeAuthorizationResult> {
  const revoked = await db.transaction(async (tx) => {
    const rows = await tx
      .update(bankAuthorizations)
      .set({ status: 'revoked', revokedAt: input.now, revokedReason: input.reason, revokedByKind: input.by })
      .where(and(
        eq(bankAuthorizations.id, input.authorizationId),
        eq(bankAuthorizations.clientId, input.clientId),
        eq(bankAuthorizations.status, 'active'),
      ))
      .returning({ id: bankAuthorizations.id, last4: bankAuthorizations.last4 });
    if (rows.length !== 1) return null;

    await tx.insert(paymentAuditLog).values({
      id: randomUUID(),
      clientId: input.clientId,
      invoiceId: null,
      action: 'bank_authorization_revoked',
      details: JSON.stringify({ authorization_id: input.authorizationId, by: input.by, reason: input.reason }),
      performedById: input.actorUserId,
      ipAddress: input.ipAddress,
      createdAt: input.now,
    });
    await failPendingAttempts(tx, {
      authorizationIds: [input.authorizationId],
      reason: 'authorization revoked',
      actorUserId: input.actorUserId,
      ipAddress: input.ipAddress,
      now: input.now,
    });
    return rows[0];
  });

  if (!revoked) return { result: 'not_active' };
  await notifyAuthorizationRevoked(input.clientId, revoked.last4);
  return { result: 'revoked' };
}

export type MaskedAuthorization = {
  id: string;
  engagementId: string;
  last4: string;
  accountType: 'checking' | 'savings';
  status: 'active' | 'revoked' | 'superseded';
  signedAt: Date;
  revokedAt: Date | null;
  revokedReason: string | null;
};

/** The only read used by screens. It never selects the routing or account number columns. */
export async function listMaskedAuthorizations(clientId: string): Promise<MaskedAuthorization[]> {
  const rows = await db
    .select({
      id: bankAuthorizations.id,
      engagementId: bankAuthorizations.serviceEngagementId,
      last4: bankAuthorizations.last4,
      accountType: bankAuthorizations.accountType,
      status: bankAuthorizations.status,
      signedAt: bankAuthorizations.signedAt,
      revokedAt: bankAuthorizations.revokedAt,
      revokedReason: bankAuthorizations.revokedReason,
    })
    .from(bankAuthorizations)
    .where(eq(bankAuthorizations.clientId, clientId))
    .orderBy(desc(bankAuthorizations.signedAt));
  return rows;
}
