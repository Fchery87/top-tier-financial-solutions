import { mkdirSync } from 'node:fs';
import { request as playwrightRequest, test as setup } from '@playwright/test';
import { config as loadEnv } from 'dotenv';
import { secretFromTotpUri, totpCode } from './totp';

loadEnv({ path: '.env.local', quiet: true });
loadEnv({ path: '.env', quiet: true });

const authDirectory = 'e2e/.auth';
const baseURL = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000';
const password = process.env.E2E_PASSWORD;

interface AuthUser {
  email: string;
  role: 'super_admin' | 'admin' | 'staff' | 'user';
  stateFile: string;
}

// Open sign-up is closed (ADR 0010), so these accounts are created before Playwright runs by the test-only seed
// helper `scripts/e2e-seed-users.mjs` against the throwaway database (see .github/workflows/e2e.yml). The emails
// here must match the ones it seeds (same env vars, same defaults).
const users: AuthUser[] = [
  { email: process.env.E2E_SUPER_ADMIN_EMAIL || 'e2e-super@example.test', role: 'super_admin', stateFile: `${authDirectory}/super-admin.json` },
  { email: process.env.E2E_ADMIN_EMAIL || 'e2e-admin@example.test', role: 'admin', stateFile: `${authDirectory}/admin.json` },
  { email: process.env.E2E_STAFF_EMAIL || 'e2e-staff@example.test', role: 'staff', stateFile: `${authDirectory}/staff.json` },
  { email: process.env.E2E_CLIENT_EMAIL || 'e2e-client@example.test', role: 'user', stateFile: `${authDirectory}/client.json` },
];

async function assertResponse(response: { ok(): boolean; status(): number; text(): Promise<string> }, action: string) {
  if (!response.ok()) throw new Error(`E2E auth setup failed while ${action}: HTTP ${response.status()} ${await response.text()}`);
}

async function signIn(context: Awaited<ReturnType<typeof playwrightRequest.newContext>>, email: string, userPassword: string) {
  const response = await context.post('/api/auth/sign-in/email', { data: { email, password: userPassword } });
  if (response.status() === 401) {
    throw new Error(`E2E auth setup could not sign in ${email}. Seed the throwaway database first: E2E_SEED_THROWAWAY=1 node scripts/e2e-seed-users.mjs`);
  }
  await assertResponse(response, `signing in ${email}`);
}

/**
 * Two-factor is optional by default, but the specs enroll TOTP anyway so they also pass
 * when MFA_REQUIRED_FOR_TEAM=true (team roles then need it before the workspace APIs
 * will answer). Enroll TOTP through the real better-auth endpoints; the verified session
 * stays in the context's cookies, so the saved storage state is already past the second factor.
 */
async function enrollTotp(context: Awaited<ReturnType<typeof playwrightRequest.newContext>>, userPassword: string, email: string) {
  const enable = await context.post('/api/auth/two-factor/enable', { data: { password: userPassword }, headers: { origin: baseURL } });
  await assertResponse(enable, `starting two-factor enrollment for ${email}`);
  const body = (await enable.json()) as { totpURI?: string };
  if (!body.totpURI) throw new Error(`E2E auth setup: no TOTP URI returned while enrolling ${email}`);
  const verify = await context.post('/api/auth/two-factor/verify-totp', {
    data: { code: totpCode(secretFromTotpUri(body.totpURI)) },
    headers: { origin: baseURL },
  });
  await assertResponse(verify, `verifying two-factor enrollment for ${email}`);
}

setup('create deterministic role-authenticated storage states', async () => {
  setup.setTimeout(120_000);
  if (!password) throw new Error('E2E_PASSWORD must be set; refusing to run authenticated browser tests without deterministic credentials.');
  mkdirSync(authDirectory, { recursive: true });

  for (const user of users) {
    const context = await playwrightRequest.newContext({ baseURL, timeout: 60_000 });
    await signIn(context, user.email, password);
    if (user.role !== 'user') await enrollTotp(context, password, user.email);
    await context.storageState({ path: user.stateFile });
    await context.dispose();
  }
});
