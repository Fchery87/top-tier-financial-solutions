// Creates the FIRST super_admin on a fresh database, where sign-up is closed and no invite can mint one (ADR 0010).
// Operator-run CLI, not an HTTP route. It refuses unless ALL hold:
//   - BOOTSTRAP_SUPER_ADMIN_TOKEN is set (32+ characters after trim) and `--token <value>` matches it,
//   - no super_admin exists (re-checked inside the transaction under an advisory lock),
//   - the email is valid and the password is 12 to 128 characters.
//
// Usage (the password is read from the environment so it never lands in shell history or the process list):
//   BOOTSTRAP_SUPER_ADMIN_TOKEN=... BOOTSTRAP_SUPER_ADMIN_PASSWORD=... \
//     npx tsx scripts/bootstrap-first-super-admin.ts --token <same token> --email you@company.com [--name "Your Name"]
// `--password <value>` is accepted but discouraged. Prints only the email created; never the password or hash.
// The new account then signs in and is prompted to enroll two-factor authentication.
import { config } from 'dotenv';
import { decideFirstSuperAdminBootstrap, describeBootstrapError } from '../src/lib/bootstrap-super-admin';

config({ path: '.env.local', quiet: true });
config({ path: '.env', quiet: true });

const USAGE = 'Usage: BOOTSTRAP_SUPER_ADMIN_TOKEN=... BOOTSTRAP_SUPER_ADMIN_PASSWORD=... npx tsx scripts/bootstrap-first-super-admin.ts --token <token> --email <email> [--name <name>]';

function argValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const { eq, sql } = await import('drizzle-orm');
  const { BOOTSTRAP_ADVISORY_LOCK_KEY } = await import('../src/lib/bootstrap-token');
  const { db } = await import('../db/client');
  const { user } = await import('../db/schema');
  const { hashCredentialPassword, insertCredentialUser, isEmailRegistered } = await import('../src/lib/invites/credential-account');

  const input = {
    configuredToken: process.env.BOOTSTRAP_SUPER_ADMIN_TOKEN,
    providedToken: argValue(args, '--token'),
    email: argValue(args, '--email'),
    password: process.env.BOOTSTRAP_SUPER_ADMIN_PASSWORD ?? argValue(args, '--password'),
  };
  const countSuperAdmins = async (executor: Pick<typeof db, 'select'>) => {
    const [row] = await executor.select({ count: sql<number>`count(*)::int` }).from(user).where(eq(user.role, 'super_admin'));
    return row?.count ?? 0;
  };

  const first = decideFirstSuperAdminBootstrap({ ...input, superAdminCount: await countSuperAdmins(db) });
  if (!first.ok) {
    console.error(`Refusing to bootstrap: ${first.reason}`);
    console.error(USAGE);
    process.exit(1);
  }

  const passwordHash = await hashCredentialPassword(input.password as string);
  const name = argValue(args, '--name')?.trim() || first.email.split('@')[0];
  const created = await db.transaction(async (tx) => {
    // Serializes two operators racing; the count is re-read under the lock.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${BOOTSTRAP_ADVISORY_LOCK_KEY}))`);
    const decision = decideFirstSuperAdminBootstrap({ ...input, superAdminCount: await countSuperAdmins(tx) });
    if (!decision.ok) return decision;
    // Checked here so a duplicate never reaches the INSERT, whose error text would carry the hash and email.
    if (await isEmailRegistered(tx, decision.email)) return { ok: false as const, reason: 'EMAIL_ALREADY_REGISTERED' };
    await insertCredentialUser(tx, { email: decision.email, name, role: 'super_admin', passwordHash, now: new Date() });
    return decision;
  });
  if (!created.ok) {
    console.error(`Refusing to bootstrap: ${created.reason}`);
    process.exit(1);
  }
  console.log(`Created super_admin: ${created.email}`);
}

main().then(
  () => process.exit(0),
  (error) => {
    // Never print error.message: drizzle appends the SQL params (hash, email, name) to it.
    console.error(`Bootstrap failed: ${describeBootstrapError(error)}`);
    process.exit(1);
  },
);
