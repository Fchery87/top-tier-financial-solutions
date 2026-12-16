// TEST-ONLY. Seeds the four Playwright accounts (super_admin, admin, staff, client), plus one client file and
// engagement for the client account, straight into a THROWAWAY
// Postgres, because open sign-up is closed (ADR 0010) and E2E can no longer register through the app.
// It is a CLI script, not an HTTP route, so nothing in the deployed app can trigger it.
//
// It refuses to run unless ALL of these hold:
//   - E2E_SEED_THROWAWAY=1 is set explicitly,
//   - NODE_ENV is not "production",
//   - PGHOST is one of the hard-coded throwaway hosts below (local or the CI service container),
//   - DATABASE_URL, when set, also points at one of those hosts (never Neon or any remote database),
//   - PGHOSTADDR, PGSERVICE and PGSERVICEFILE are unset (they can silently redirect psql to another server),
//   - PGUSER and PGDATABASE are set, and every seeded email ends with @example.test.
// psql is then invoked with an explicit host/port/user/database and a minimal environment (never process.env), and
// the transaction aborts if the target database already holds any user whose email does not end with @example.test.
//
// Usage (CI, see .github/workflows/e2e.yml):
//   E2E_SEED_THROWAWAY=1 PGHOST=localhost PGUSER=e2e PGPASSWORD=e2e PGDATABASE=e2e E2E_PASSWORD=... node scripts/e2e-seed-users.mjs
// Requires the `psql` client. Prints only emails and roles, never the password or its hash.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { hashPassword } from 'better-auth/crypto';

const THROWAWAY_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'postgres']);
const TEST_EMAIL_SUFFIX = '@example.test';
const REDIRECTING_PG_VARIABLES = ['PGHOSTADDR', 'PGSERVICE', 'PGSERVICEFILE'];
// Only what psql needs to start (PATH lookup and Windows runtime); no PG* variable and no secrets.
const PSQL_PASSTHROUGH = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP'];

function refuse(reason) {
  console.error(`e2e-seed-users: refusing to run: ${reason}`);
  process.exit(1);
}

export function checkThrowawayTarget(env) {
  if (env.E2E_SEED_THROWAWAY !== '1') return 'E2E_SEED_THROWAWAY=1 is not set';
  if (env.NODE_ENV === 'production') return 'NODE_ENV is production';
  if (!THROWAWAY_HOSTS.has(String(env.PGHOST ?? '').toLowerCase())) return 'PGHOST is not a local or CI throwaway host';
  if (env.DATABASE_URL) {
    let host;
    try {
      host = new URL(env.DATABASE_URL).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    } catch {
      return 'DATABASE_URL is not a valid URL';
    }
    if (!THROWAWAY_HOSTS.has(host)) return 'DATABASE_URL points at a non-throwaway host';
  }
  for (const name of REDIRECTING_PG_VARIABLES) if (env[name]) return `${name} is set and could redirect psql to another server`;
  if (!env.PGUSER || !env.PGDATABASE) return 'PGUSER and PGDATABASE must be set explicitly';
  if (!/^\d{1,5}$/.test(String(env.PGPORT ?? '5432'))) return 'PGPORT is not a port number';
  if (!env.E2E_PASSWORD || env.E2E_PASSWORD.length < 12) return 'E2E_PASSWORD must be set (12+ characters)';
  for (const { email } of E2E_USERS(env)) {
    if (!email.trim().toLowerCase().endsWith(TEST_EMAIL_SUFFIX)) return `seeded email ${email} does not end with ${TEST_EMAIL_SUFFIX}`;
  }
  return null;
}

/** psql arguments and a minimal environment: nothing from process.env except what psql needs to start. */
export function buildPsqlInvocation(env) {
  const args = ['-h', String(env.PGHOST), '-p', String(env.PGPORT ?? '5432'), '-U', String(env.PGUSER), '-d', String(env.PGDATABASE), '-v', 'ON_ERROR_STOP=1', '-q'];
  const childEnv = {};
  for (const name of PSQL_PASSTHROUGH) if (env[name] !== undefined) childEnv[name] = env[name];
  if (env.PGPASSWORD) childEnv.PGPASSWORD = env.PGPASSWORD;
  return { args, env: childEnv };
}

/** Aborts the seeding transaction when the database holds anything but throwaway test users. */
export const REFUSE_REAL_USERS_SQL = `DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "user" WHERE lower(email) NOT LIKE '%${TEST_EMAIL_SUFFIX}') THEN
    RAISE EXCEPTION 'e2e-seed-users: database contains a user that is not a test account';
  END IF;
END $$;`;

const literal = (value) => `'${String(value).replace(/'/g, "''")}'`;

export const E2E_USERS = (env) => [
  { email: env.E2E_SUPER_ADMIN_EMAIL || 'e2e-super@example.test', role: 'super_admin' },
  { email: env.E2E_ADMIN_EMAIL || 'e2e-admin@example.test', role: 'admin' },
  { email: env.E2E_STAFF_EMAIL || 'e2e-staff@example.test', role: 'staff' },
  { email: env.E2E_CLIENT_EMAIL || 'e2e-client@example.test', role: 'user' },
];

export const E2E_PORTAL_CLIENT_ID = 'e2e-portal-client';
export const E2E_PORTAL_ENGAGEMENT_ID = 'e2e-portal-engagement';

/**
 * A throwaway client file and active Credit Restoration engagement for the seeded portal user only, so the portal
 * Overview renders real server-loaded data in E2E (e2e/portal.spec.ts). Fixed ids make a reseed reset them: the
 * client is relinked and unarchived and the engagement reopened. Plain-text names are fine here (the app reads
 * non-ciphertext values as is). Nothing else is seeded: agreements, documents and messages come from route fixtures.
 */
export function buildPortalSeedStatements(env) {
  const client = E2E_USERS(env).find(({ role }) => role === 'user');
  const email = client.email.trim().toLowerCase();
  return [
    `INSERT INTO "clients" (id, user_id, first_name, last_name, email, status, created_at, updated_at)
       SELECT ${literal(E2E_PORTAL_CLIENT_ID)}, u.id, 'E2E', 'Portal Client', u.email, 'active', now(), now() FROM "user" u WHERE u.email = ${literal(email)}
       ON CONFLICT (id) DO UPDATE SET user_id = EXCLUDED.user_id, email = EXCLUDED.email, archived_at = NULL, updated_at = now();`,
    `INSERT INTO "service_engagements" (id, client_id, service_type, status, lifecycle_stage, opened_at, created_at, updated_at)
       VALUES (${literal(E2E_PORTAL_ENGAGEMENT_ID)}, ${literal(E2E_PORTAL_CLIENT_ID)}, 'credit_restoration', 'active', 'onboarding_documents_required', now(), now(), now())
       ON CONFLICT (id) DO UPDATE SET status = 'active', lifecycle_stage = 'onboarding_documents_required', closed_at = NULL, closure_reason = NULL, updated_at = now();`,
  ];
}

/**
 * The seed transaction. Reseeding also resets MFA (the flag and the two_factor rows) so a rerun against the same
 * throwaway database can sign in with a password alone and enroll TOTP again, instead of hitting twoFactorRedirect.
 */
export function buildSeedStatements(env, passwordHash, newId = randomUUID) {
  const statements = ['BEGIN;', REFUSE_REAL_USERS_SQL];
  for (const { email, role } of E2E_USERS(env)) {
    const normalized = email.trim().toLowerCase();
    statements.push(
      `INSERT INTO "user" (id, name, email, email_verified, role, created_at, updated_at)
       VALUES (${literal(newId())}, ${literal(normalized.split('@')[0])}, ${literal(normalized)}, true, ${literal(role)}, now(), now())
       ON CONFLICT (email) DO UPDATE SET role = EXCLUDED.role, two_factor_enabled = false, updated_at = now();`,
      `DELETE FROM "two_factor" WHERE user_id = (SELECT id FROM "user" WHERE email = ${literal(normalized)});`,
      `DELETE FROM "account" WHERE provider_id = 'credential' AND user_id = (SELECT id FROM "user" WHERE email = ${literal(normalized)});`,
      `INSERT INTO "account" (id, account_id, provider_id, user_id, password, created_at, updated_at)
       SELECT ${literal(newId())}, u.id, 'credential', u.id, ${literal(passwordHash)}, now(), now() FROM "user" u WHERE u.email = ${literal(normalized)};`,
    );
  }
  statements.push(...buildPortalSeedStatements(env), 'COMMIT;');
  return statements;
}

/** Runs the SQL through psql using the isolated invocation (explicit args, minimal env), never process.env. */
export function runSeedSql(sql, env, spawn = spawnSync) {
  const invocation = buildPsqlInvocation(env);
  return spawn('psql', invocation.args, { input: sql, stdio: ['pipe', 'inherit', 'inherit'], env: invocation.env });
}

async function main() {
  const problem = checkThrowawayTarget(process.env);
  if (problem) refuse(problem);

  const passwordHash = await hashPassword(process.env.E2E_PASSWORD);
  const result = runSeedSql(buildSeedStatements(process.env, passwordHash).join('\n'), process.env);
  if (result.status !== 0) refuse('psql failed while seeding');
  for (const { email, role } of E2E_USERS(process.env)) console.log(`seeded ${role}: ${email}`);
  console.log(`seeded portal client file and engagement: ${E2E_PORTAL_CLIENT_ID}`);
}

// Run only when invoked as a script, so tests can import the guard without seeding anything.
if (process.argv[1]?.replace(/\\/g, '/').endsWith('scripts/e2e-seed-users.mjs')) {
  await main();
}
