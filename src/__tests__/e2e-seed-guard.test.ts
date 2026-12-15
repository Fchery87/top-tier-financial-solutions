// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { checkThrowawayTarget } from '../../scripts/e2e-seed-users.mjs';

const ok = { E2E_SEED_THROWAWAY: '1', NODE_ENV: 'development', PGHOST: 'localhost', E2E_PASSWORD: 'E2e-ci-Passw0rd-Not-Real!' };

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
  ])('refuses %s', (_label, env) => {
    expect(checkThrowawayTarget(env)).toEqual(expect.any(String));
  });
});
