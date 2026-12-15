import { describe, expect, it } from 'vitest';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { buildAuthOptions } from '@/lib/auth-options';

const BASE = 'http://localhost:3000/api/auth';

function createTestAuth() {
  const store: Record<string, Record<string, unknown>[]> = {
    user: [],
    session: [],
    account: [],
    verification: [],
  };
  const auth = betterAuth({
    ...buildAuthOptions(),
    secret: 'test-secret-test-secret-test-secret-123',
    baseURL: 'http://localhost:3000',
    database: memoryAdapter(store),
  });
  return { auth, store };
}

function jsonRequest(path: string, body: unknown, cookie?: string) {
  return new Request(`${BASE}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://localhost:3000',
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

/** Open sign-up is closed (invite-only), so tests seed a credential user the way the invite flow does. */
async function seedAndSignIn(auth: ReturnType<typeof createTestAuth>['auth'], email: string, password: string) {
  const context = await auth.$context;
  const created = await context.internalAdapter.createUser({ email, name: email.split('@')[0], emailVerified: false }, { method: 'admin' });
  await context.internalAdapter.linkAccount({ userId: created.id, providerId: 'credential', accountId: created.id, password: await context.password.hash(password) });
  const response = await auth.handler(jsonRequest('/sign-in/email', { email, password }));
  const cookie = response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
  return { response, cookie };
}

describe('auth admin surface', () => {
  it('refuses open public sign-up with 403 and creates no user (invite-only, ADR 0010)', async () => {
    const { auth, store } = createTestAuth();

    const response = await auth.handler(jsonRequest('/sign-up/email', {
      email: 'attacker@example.com',
      password: 'correct-horse-battery',
      name: 'Attacker',
      role: 'super_admin',
    }));

    expect(response.status).toBe(403);
    expect(store.user).toHaveLength(0);
    expect(store.account).toHaveLength(0);
  });

  it('still signs in an invited (seeded) credential user', async () => {
    const { auth } = createTestAuth();
    const { response } = await seedAndSignIn(auth, 'invited@example.com', 'correct-horse-battery');
    expect(response.status).toBe(200);
  });

  it('uses the same 12 to 128 character password bounds as invite redemption', async () => {
    const options = buildAuthOptions().emailAndPassword;
    expect(options.minPasswordLength).toBe(12);
    expect(options.maxPasswordLength).toBe(128);

    const { auth } = createTestAuth();
    const { cookie } = await seedAndSignIn(auth, 'member@example.com', 'correct-horse-battery');
    const tooShort = await auth.handler(jsonRequest('/change-password', { currentPassword: 'correct-horse-battery', newPassword: 'eleven-char' }, cookie));
    expect(tooShort.status).toBe(400);
    const longEnough = await auth.handler(jsonRequest('/change-password', { currentPassword: 'correct-horse-battery', newPassword: 'twelve-chars' }, cookie));
    expect(longEnough.status).toBe(200);
  });

  it.each([
    '/admin/set-user-password',
    '/admin/impersonate-user',
    '/admin/remove-user',
    '/admin/set-role',
    '/admin/ban-user',
    '/admin/create-user',
  ])('does not serve the better-auth admin endpoint %s', async (path) => {
    const { auth, store } = createTestAuth();
    const { cookie } = await seedAndSignIn(auth, 'admin@example.com', 'correct-horse-battery');
    store.user[0].role = 'admin';
    const userId = String(store.user[0].id);

    const response = await auth.handler(jsonRequest(path, { userId, email: 'new@example.com', password: 'correct-horse-battery', name: 'New', newPassword: 'pwned-password-1', role: 'super_admin' }, cookie));

    expect(response.status).toBe(404);
  });
});
