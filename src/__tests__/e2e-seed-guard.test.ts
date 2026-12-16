// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { E2E_PORTAL_CLIENT_ID, E2E_PORTAL_ENGAGEMENT_ID, REFUSE_REAL_USERS_SQL, buildPortalSeedStatements, buildPsqlInvocation, buildSeedStatements, checkThrowawayTarget, runSeedSql } from '../../scripts/e2e-seed-users.mjs';

const ok = { E2E_SEED_THROWAWAY: '1', NODE_ENV: 'development', PGHOST: 'localhost', PGUSER: 'e2e', PGDATABASE: 'e2e', E2E_PASSWORD: 'E2e-ci-Passw0rd-Not-Real!' };

describe('E2E seed helper guard (test-only; never runs against production)', () => {
  it('runs against the CI service container or a local throwaway Postgres', () => {
    expect(checkThrowawayTarget(ok)).toBeNull();
    expect(checkThrowawayTarget({ ...ok, PGHOST: 'postgres', DATABASE_URL: 'postgresql://e2e:e2e@postgres:5432/e2e?sslmode=disable' })).toBeNull();
  });

  it.each([
    ['without the explicit opt-in flag', { ...ok, E2E_SEED_THROWAWAY: undefined }],
    ['with the flag set to anything but 1', { ...ok, E2E_SEED_THROWAWAY: 'true' }],
    ['when NODE_ENV is production', { ...ok, NODE_ENV: 'production' }],
    ['against a remote PGHOST', { ...ok, PGHOST: 'ep-cool-name-123.us-east-2.aws.neon.tech' }],
    ['without PGHOST', { ...ok, PGHOST: undefined }],
    ['when DATABASE_URL points at a remote host', { ...ok, DATABASE_URL: 'postgresql://u:p@ep-x.neon.tech/db' }],
    ['when DATABASE_URL is not a URL', { ...ok, DATABASE_URL: 'not a url' }],
    ['without a password', { ...ok, E2E_PASSWORD: undefined }],
    ['when PGHOSTADDR could redirect psql', { ...ok, PGHOSTADDR: '203.0.113.9' }],
    ['when PGSERVICE could redirect psql', { ...ok, PGSERVICE: 'prod' }],
    ['when PGSERVICEFILE could redirect psql', { ...ok, PGSERVICEFILE: '/tmp/pg_service.conf' }],
    ['without an explicit PGUSER', { ...ok, PGUSER: undefined }],
    ['without an explicit PGDATABASE', { ...ok, PGDATABASE: undefined }],
    ['with a non-numeric PGPORT', { ...ok, PGPORT: '5432; drop' }],
    ['when a seeded email is not an @example.test address', { ...ok, E2E_ADMIN_EMAIL: 'admin@realcompany.com' }],
  ])('refuses %s', (_label, env) => {
    expect(checkThrowawayTarget(env)).toEqual(expect.any(String));
  });
});

describe('E2E seed psql invocation', () => {
  const env = { ...ok, PGPORT: '5433', PGPASSWORD: 'pw', PATH: '/usr/bin', SystemRoot: 'C:\Windows', PGSSLMODE: 'require', PGOPTIONS: '-c x=1', DATABASE_URL: 'postgresql://x@localhost/db', BETTER_AUTH_SECRET: 'secret', E2E_PASSWORD: 'E2e-ci-Passw0rd-Not-Real!' };

  it('passes the connection explicitly as arguments', () => {
    expect(buildPsqlInvocation(env).args).toEqual(['-h', 'localhost', '-p', '5433', '-U', 'e2e', '-d', 'e2e', '-v', 'ON_ERROR_STOP=1', '-q']);
    expect(buildPsqlInvocation({ ...env, PGPORT: undefined }).args).toContain('5432');
  });

  it('does not inherit the process environment: only PATH, Windows essentials and PGPASSWORD', () => {
    expect(buildPsqlInvocation(env).env).toEqual({ PATH: '/usr/bin', SystemRoot: 'C:\Windows', PGPASSWORD: 'pw' });
  });

  it('aborts when the database already holds a user that is not an @example.test account', () => {
    expect(REFUSE_REAL_USERS_SQL).toContain(`NOT LIKE '%@example.test'`);
    expect(REFUSE_REAL_USERS_SQL).toContain('RAISE EXCEPTION');
  });

  it('is the invocation the real seed run uses: explicit args, minimal env, no PGOPTIONS', () => {
    const spawn = vi.fn(() => ({ status: 0 }));
    runSeedSql('SELECT 1;', env, spawn as never);
    const [command, args, options] = spawn.mock.calls[0] as unknown as [string, string[], { env: Record<string, string>; input: string }];
    expect(command).toBe('psql');
    expect(args).toEqual(buildPsqlInvocation(env).args);
    expect(options.env).toEqual(buildPsqlInvocation(env).env);
    expect(options.env).not.toHaveProperty('PGOPTIONS');
    expect(options.env).not.toHaveProperty('DATABASE_URL');
    expect(options.input).toBe('SELECT 1;');
  });
});

describe('E2E seed statements', () => {
  it('resets MFA state for every seeded user so reruns can enroll TOTP again', () => {
    const sql = buildSeedStatements(ok, 'hash').join('\n');
    expect(sql).toContain('two_factor_enabled = false');
    expect(sql.match(/DELETE FROM "two_factor"/g)).toHaveLength(4);
    expect(sql.startsWith('BEGIN;')).toBe(true);
    expect(sql.trimEnd().endsWith('COMMIT;')).toBe(true);
  });

  it('seeds one client file and active engagement for the seeded portal user only, inside the guarded transaction', () => {
    const statements = buildSeedStatements(ok, 'hash');
    const portal = buildPortalSeedStatements(ok);
    expect(portal).toHaveLength(2);
    // After the real-user check and before COMMIT, so a database with real users never gets them.
    const refuse = statements.indexOf(REFUSE_REAL_USERS_SQL);
    for (const statement of portal) {
      expect(statements.indexOf(statement)).toBeGreaterThan(refuse);
      expect(statements.indexOf(statement)).toBeLessThan(statements.indexOf('COMMIT;'));
    }
    expect(portal[0]).toContain(`WHERE u.email = 'e2e-client@example.test'`);
    expect(portal[0]).toContain(`'${E2E_PORTAL_CLIENT_ID}'`);
    expect(portal[1]).toContain(`'${E2E_PORTAL_ENGAGEMENT_ID}'`);
    expect(portal[1]).toContain(`'credit_restoration', 'active'`);
  });

  it('links the portal client to an overridden client email, still an @example.test address', () => {
    expect(buildPortalSeedStatements({ ...ok, E2E_CLIENT_EMAIL: 'Portal-Two@Example.test' })[0]).toContain(`'portal-two@example.test'`);
  });
});
