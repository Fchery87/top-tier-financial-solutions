# Phase 0: Capability-Based Route Authorization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move seven workspace API routes from hand-rolled role checks to `requireCapability`, so role is read from the database, the MFA rule applies, and staff get exactly the access their capabilities allow.

**Architecture:** Each handler replaces its `auth.api.getSession` + `session.user.role` check with `requireCapability(<capability>)`. A null result returns the route's existing denial wrapped in `capabilityDeniedResponse(...)`. Where a handler used `session.user.id`, it uses the returned `AdminSessionUser.id`.

**Tech Stack:** Next.js 16 route handlers, Better Auth, Vitest.

**Spec:** `docs/superpowers/specs/2026-11-27-client-management-roadmap.md` (Phase 0)

## Global Constraints

- Use `requireCapability` from `@/lib/admin-session` and `capabilityDeniedResponse` from `@/lib/capability-denial`. Never read `session.user.role` in these routes.
- Refusal status codes do not change: keep each route's current 401/403 body as the `fallback` passed to `capabilityDeniedResponse`.
- `settings/llm/test` stays super-admin only.
- Do not touch `disputes/drafts/generate/route.ts`; it re-exports `generate-letter`, which already uses `requireCapability`.
- Run `npm run typecheck`, `npm run lint` and the touched test files after every task. Run `npm run validate` before the final commit.
- Conventional Commits. End every commit message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Capability map

| Route | Handler | Capability |
|---|---|---|
| `agreements/route.ts` | GET | `agreements:read` |
| `agreements/route.ts` | POST `type: 'template'` | `templates:write` |
| `agreements/route.ts` | POST otherwise (send agreement) | `agreements:write` |
| `agreements/[id]/route.ts` | GET | `agreements:read` |
| `agreements/[id]/route.ts` | PUT, DELETE with `type` = `template` | `templates:write` |
| `agreements/[id]/route.ts` | PUT, DELETE otherwise | `agreements:write` |
| `messages/route.ts` | GET | `messages:read` |
| `messages/route.ts` | POST | `messages:write` |
| `messages/attachments/route.ts` | GET | `messages:read` |
| `messages/attachments/route.ts` | POST, DELETE | `messages:write` |
| `tasks/route.ts` | GET / POST | `tasks:read` / `tasks:write` (already chosen in `validateAdmin`) |
| `disputes/methodologies/route.ts` | GET | `disputes:read` |
| `settings/llm/test/route.ts` | POST | `settings:write`, then `role === 'super_admin'` |

Because the agreements handlers pick the capability from the request `type`, they parse `type` first (query string for GET/DELETE, body for POST/PUT), then authorize, then continue. A request with an invalid JSON body is still refused with 401/403 before any database work: if the body cannot be parsed, authorize with the stricter capability (`templates:write`).

---

### Task 1: Shared test helper for capability refusal

**Files:**
- Create: `src/__tests__/fixtures/capability.ts`

**Interfaces:**
- Produces: `staffUser`, `adminUser`, `superAdminUser` (type `AdminSessionUser`), used by every later task's tests.

- [ ] **Step 1: Write the helper**

```ts
import type { AdminSessionUser } from '@/lib/admin-session';

export const staffUser: AdminSessionUser = { id: 'staff-1', email: 'staff@example.com', role: 'staff' };
export const adminUser: AdminSessionUser = { id: 'admin-1', email: 'admin@example.com', role: 'admin' };
export const superAdminUser: AdminSessionUser = { id: 'super-1', email: 'super@example.com', role: 'super_admin' };
```

- [ ] **Step 2: Typecheck**

Run: `npm run typecheck`
Expected: exit 0.

(Committed with Task 2.)

---

### Task 2: Agreements routes

**Files:**
- Modify: `src/app/api/workspace/agreements/route.ts`
- Modify: `src/app/api/workspace/agreements/[id]/route.ts`
- Modify: `src/__tests__/api/admin/agreements-create.test.ts` (mock `requireCapability` instead of `auth`)
- Create: `src/__tests__/api/admin/agreements-capabilities.test.ts`

**Interfaces:**
- Consumes: `staffUser` from Task 1.

- [ ] **Step 1: Write the failing test**

`src/__tests__/api/admin/agreements-capabilities.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { staffUser } from '@/__tests__/fixtures/capability';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));

describe('agreements routes authorize by capability', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('GET asks for agreements:read and refuses without it', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { GET } = await import('@/app/api/workspace/agreements/route');

    const response = await GET(new NextRequest('http://localhost/api/workspace/agreements?type=agreements'));

    expect(requireCapabilityMock).toHaveBeenCalledWith('agreements:read');
    expect(response.status).toBe(401);
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('POST of a template asks for templates:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/agreements/route');

    const response = await POST(new NextRequest('http://localhost/api/workspace/agreements', {
      method: 'POST',
      body: JSON.stringify({ type: 'template', name: 'X', content: '<p></p>' }),
    }));

    expect(requireCapabilityMock).toHaveBeenCalledWith('templates:write');
    expect(response.status).toBe(401);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('POST sending an agreement asks for agreements:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/agreements/route');

    await POST(new NextRequest('http://localhost/api/workspace/agreements', {
      method: 'POST',
      body: JSON.stringify({ type: 'agreement', clientId: 'client-1', templateId: 'template-1' }),
    }));

    expect(requireCapabilityMock).toHaveBeenCalledWith('agreements:write');
  });

  it('PUT of a template by id asks for templates:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { PUT } = await import('@/app/api/workspace/agreements/[id]/route');

    const response = await PUT(
      new NextRequest('http://localhost/api/workspace/agreements/t-1', { method: 'PUT', body: JSON.stringify({ type: 'template' }) }),
      { params: Promise.resolve({ id: 't-1' }) },
    );

    expect(requireCapabilityMock).toHaveBeenCalledWith('templates:write');
    expect(response.status).toBe(401);
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  it('a staff user with agreements:read reaches the handler', async () => {
    requireCapabilityMock.mockResolvedValue(staffUser);
    const { GET } = await import('@/app/api/workspace/agreements/[id]/route');

    dbMock.select.mockReturnValue({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }),
    });

    const response = await GET(
      new NextRequest('http://localhost/api/workspace/agreements/t-1?type=template'),
      { params: Promise.resolve({ id: 't-1' }) },
    );

    expect(requireCapabilityMock).toHaveBeenCalledWith('agreements:read');
    expect(response.status).toBe(404);
  });
});
```

Before running, read `agreements/[id]/route.ts` GET for type `template` and confirm an empty result returns 404. If it returns a different status, change the last expectation to that status and note it in the commit message.

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/__tests__/api/admin/agreements-capabilities.test.ts`
Expected: FAIL. `requireCapabilityMock` is never called, because the route still uses `auth.api.getSession`.

- [ ] **Step 3: Implement**

In `agreements/route.ts`, add:

```ts
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
```

Remove the `auth` and `headers` imports if nothing else uses them. In GET, replace the session block with:

```ts
const adminUser = await requireCapability('agreements:read');
if (!adminUser) {
  return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
}
```

In POST, read the body first, then authorize:

```ts
const body = await request.json().catch(() => null) as { type?: unknown } | null;
const capability = body?.type === 'agreement' ? 'agreements:write' : 'templates:write';
const adminUser = await requireCapability(capability);
if (!adminUser) {
  return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
}
if (!body) {
  return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
}
```

Then use `body` where the handler previously called `request.json()`, and replace every `session.user.id` with `adminUser.id`. The condition above sends any `type` other than `'agreement'` to `templates:write`, the stricter capability. Check the existing POST: if it treats a missing `type` as sending an agreement, use `body?.type === 'template' ? 'templates:write' : 'agreements:write'` instead, so behaviour matches.

In `agreements/[id]/route.ts`, apply the same pattern. GET and DELETE read `type` from `searchParams` (default `'template'`). PUT reads it from the body. Choose the capability from the table above.

Update `agreements-create.test.ts`: replace the `@/lib/auth` mock with

```ts
const requireCapabilityMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
```

and in `beforeEach`, replace `getSessionMock.mockResolvedValue(...)` with `requireCapabilityMock.mockResolvedValue(adminUser)`, importing `adminUser` from the fixture.

- [ ] **Step 4: Run the tests**

Run: `npx vitest run src/__tests__/api/admin/agreements-capabilities.test.ts src/__tests__/api/admin/agreements-create.test.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck, lint, commit**

```bash
npm run typecheck && npm run lint
git add src/__tests__/fixtures/capability.ts src/app/api/workspace/agreements src/__tests__/api/admin/agreements-capabilities.test.ts src/__tests__/api/admin/agreements-create.test.ts
git commit -m "fix(agreements): authorize agreement routes by capability"
```

---

### Task 3: Messages and attachments routes

**Files:**
- Modify: `src/app/api/workspace/messages/route.ts`
- Modify: `src/app/api/workspace/messages/attachments/route.ts`
- Modify: `src/__tests__/api/admin/message-attachment-upload-rate-limit.test.ts` if it mocks `@/lib/auth`
- Create: `src/__tests__/api/admin/messages-capabilities.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));

describe('message routes authorize by capability', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(null);
  });

  it('GET messages asks for messages:read', async () => {
    const { GET } = await import('@/app/api/workspace/messages/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/messages'));
    expect(requireCapabilityMock).toHaveBeenCalledWith('messages:read');
    expect(response.status).toBe(401);
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('POST messages asks for messages:write', async () => {
    const { POST } = await import('@/app/api/workspace/messages/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/messages', { method: 'POST', body: '{}' }));
    expect(requireCapabilityMock).toHaveBeenCalledWith('messages:write');
    expect(response.status).toBe(401);
  });

  it('GET attachments asks for messages:read', async () => {
    const { GET } = await import('@/app/api/workspace/messages/attachments/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/messages/attachments?id=a-1'));
    expect(requireCapabilityMock).toHaveBeenCalledWith('messages:read');
    expect(response.status).toBe(401);
  });

  it('DELETE attachments asks for messages:write', async () => {
    const { DELETE } = await import('@/app/api/workspace/messages/attachments/route');
    const response = await DELETE(new NextRequest('http://localhost/api/workspace/messages/attachments?id=a-1', { method: 'DELETE' }));
    expect(requireCapabilityMock).toHaveBeenCalledWith('messages:write');
    expect(response.status).toBe(401);
  });
});
```

The attachment POST is wrapped in `rateLimited(uploadLimiter)`. Its capability check is covered by updating `message-attachment-upload-rate-limit.test.ts` to mock `requireCapability`.

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/__tests__/api/admin/messages-capabilities.test.ts`
Expected: FAIL, `requireCapabilityMock` not called.

- [ ] **Step 3: Implement**

In both files, replace each session block with

```ts
const adminUser = await requireCapability('<capability from the table>');
if (!adminUser) {
  return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
}
```

and replace `session.user.id` with `adminUser.id`, and `session.user.name` (if used for the sender name) with a lookup the handler already does or `adminUser.email`. Read the handler first: if it stores `session.user.name` as the sender's display name, keep that value by loading the name from the `user` table by `adminUser.id`, since `AdminSessionUser` has no name.

- [ ] **Step 4: Run the tests**

Run: `npx vitest run src/__tests__/api/admin/messages-capabilities.test.ts src/__tests__/api/admin/message-attachment-upload-rate-limit.test.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck, lint, commit**

```bash
npm run typecheck && npm run lint
git add src/app/api/workspace/messages src/__tests__/api/admin/messages-capabilities.test.ts src/__tests__/api/admin/message-attachment-upload-rate-limit.test.ts
git commit -m "fix(messages): authorize message routes by capability"
```

---

### Task 4: Tasks and dispute methodologies routes

**Files:**
- Modify: `src/app/api/workspace/tasks/route.ts:14-29`
- Modify: `src/app/api/workspace/disputes/methodologies/route.ts:14-26`
- Create: `src/__tests__/api/admin/tasks-methodologies-capabilities.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));

describe('tasks and methodologies authorize by capability', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(null);
  });

  it('GET tasks asks for tasks:read', async () => {
    const { GET } = await import('@/app/api/workspace/tasks/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/tasks'));
    expect(requireCapabilityMock).toHaveBeenCalledWith('tasks:read');
    expect([401, 403]).toContain(response.status);
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('POST tasks asks for tasks:write', async () => {
    const { POST } = await import('@/app/api/workspace/tasks/route');
    await POST(new NextRequest('http://localhost/api/workspace/tasks', { method: 'POST', body: '{}' }));
    expect(requireCapabilityMock).toHaveBeenCalledWith('tasks:write');
  });

  it('GET methodologies asks for disputes:read', async () => {
    const { GET } = await import('@/app/api/workspace/disputes/methodologies/route');
    const response = await GET(new Request('http://localhost/api/workspace/disputes/methodologies'));
    expect(requireCapabilityMock).toHaveBeenCalledWith('disputes:read');
    expect(response.status).toBe(401);
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/__tests__/api/admin/tasks-methodologies-capabilities.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

In `tasks/route.ts`, replace the body of `validateAdmin` so callers keep working:

```ts
async function validateAdmin(capability: Capability) {
  const user = await requireCapability(capability);
  if (!user) return { error: 'Forbidden' as const };
  return { user };
}
```

Then find each caller's error branch and wrap its response in `capabilityDeniedResponse(...)`. The old function returned `'Unauthorized'` for no session and `'Forbidden'` for a missing capability. Check what status each caller sends for `'Forbidden'`, and keep using that status. Callers that read `adminUser.user.name` must switch to fields on `AdminSessionUser` (`id`, `email`, `role`). Remove the now-unused `auth`, `getUserRole` and `can` imports.

In `disputes/methodologies/route.ts`, replace its local session check with `requireCapability('disputes:read')` and the `capabilityDeniedResponse` pattern.

- [ ] **Step 4: Run the tests, plus the existing task tests**

Run: `npx vitest run src/__tests__/api/admin/tasks-methodologies-capabilities.test.ts` and then `npx vitest run -t "tasks"`
Expected: PASS. Update any existing task route test that mocks `@/lib/auth` to mock `requireCapability` instead, using the fixture users.

- [ ] **Step 5: Typecheck, lint, commit**

```bash
npm run typecheck && npm run lint
git add src/app/api/workspace/tasks src/app/api/workspace/disputes/methodologies src/__tests__
git commit -m "fix(tasks): authorize tasks and methodologies by capability with MFA rule"
```

---

### Task 5: LLM connection test route

**Files:**
- Modify: `src/app/api/workspace/settings/llm/test/route.ts:16-41`
- Modify: `src/__tests__/api/admin/settings-llm-test-route.test.ts`

- [ ] **Step 1: Update the test first**

Replace the `@/lib/auth` mock with a `requireCapability` mock. Set it to `superAdminUser` in `beforeEach`. Add:

```ts
it('refuses an admin who is not a super admin', async () => {
  requireCapabilityMock.mockResolvedValue(adminUser);
  const { POST } = await import('@/app/api/workspace/settings/llm/test/route');
  const response = await POST(new Request('http://localhost/api/workspace/settings/llm/test', { method: 'POST' }) as never);
  expect(requireCapabilityMock).toHaveBeenCalledWith('settings:write');
  expect(response.status).toBe(403);
  expect(getLLMConfigMock).not.toHaveBeenCalled();
});

it('refuses when requireCapability refuses', async () => {
  requireCapabilityMock.mockResolvedValue(null);
  const { POST } = await import('@/app/api/workspace/settings/llm/test/route');
  const response = await POST(new Request('http://localhost/api/workspace/settings/llm/test', { method: 'POST' }) as never);
  expect([401, 403]).toContain(response.status);
  expect(getLLMConfigMock).not.toHaveBeenCalled();
});
```

Before writing these, read the current route: use the status it returns today for a non-super-admin as the expected value.

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/__tests__/api/admin/settings-llm-test-route.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

```ts
async function checkSuperAdmin() {
  const user = await requireCapability('settings:write');
  if (!user) return { authorized: false as const, error: 'Unauthorized', status: 401 };
  if (user.role !== 'super_admin') return { authorized: false as const, error: 'Super admin access required', status: 403 };
  return { authorized: true as const, userId: user.id };
}
```

In POST, return `capabilityDeniedResponse(NextResponse.json({ error }, { status }))` when the check fails. Keep the status values the route returns today if they differ from the ones above.

- [ ] **Step 4: Run the test**

Run: `npx vitest run src/__tests__/api/admin/settings-llm-test-route.test.ts`
Expected: PASS.

- [ ] **Step 5: Full validation and commit**

```bash
npm run validate
git add src/app/api/workspace/settings/llm/test/route.ts src/__tests__/api/admin/settings-llm-test-route.test.ts
git commit -m "fix(settings): authorize LLM test route through requireCapability"
```

Then confirm no hand-rolled role checks remain:

Run: `rg -n "session.user.role" src/app/api/workspace`
Expected: no matches.
