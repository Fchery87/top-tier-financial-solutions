import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { account, user } from '@/db/schema';
import { auth } from '@/lib/auth';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<Tx, 'select'>;

export { MAX_INVITE_PASSWORD_LENGTH, MIN_INVITE_PASSWORD_LENGTH } from './password-policy';

/** Hashes with the password hasher Better Auth is configured with, so the account signs in through Better Auth. */
export async function hashCredentialPassword(password: string): Promise<string> {
  const context = await auth.$context;
  return context.password.hash(password);
}

/**
 * Portal accounts get a non-PII display label (the email's local part). The client's legal name stays encrypted on
 * the client record; copying it into the plaintext `user.name` would defeat that.
 */
export function portalDisplayName(email: string): string {
  return email.trim().split('@')[0] || 'Client';
}

export async function isEmailRegistered(executor: Executor, email: string): Promise<boolean> {
  const rows = await executor
    .select({ id: user.id })
    .from(user)
    .where(sql`lower(${user.email}) = ${email.trim().toLowerCase()}`)
    .limit(1);
  return rows.length > 0;
}

/**
 * Creates a Better Auth email/password user inside the caller's transaction, with the same rows Better Auth's own
 * sign-up writes (a `user` row and a `credential` account holding the hash). Open sign-up is disabled, so this is
 * the only way an account is created; it runs in the invite's transaction so the invite claim, the user and the
 * client link commit or roll back together. A duplicate email fails on `user_email_unique`.
 */
export async function insertCredentialUser(tx: Tx, input: {
  email: string;
  name: string;
  role: 'user' | 'staff' | 'admin' | 'super_admin';
  passwordHash: string;
  now: Date;
}): Promise<string> {
  const userId = randomUUID();
  await tx.insert(user).values({
    id: userId,
    name: input.name,
    email: input.email.trim().toLowerCase(),
    emailVerified: false,
    role: input.role,
    createdAt: input.now,
    updatedAt: input.now,
  });
  await tx.insert(account).values({
    id: randomUUID(),
    accountId: userId,
    providerId: 'credential',
    userId,
    password: input.passwordHash,
    createdAt: input.now,
    updatedAt: input.now,
  });
  return userId;
}
