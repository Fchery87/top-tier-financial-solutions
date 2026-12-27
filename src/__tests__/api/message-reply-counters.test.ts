import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import { SQL } from 'drizzle-orm';
import { messageThreads } from '@/db/schema';

type Thread = { id: string; clientId: string; status: string; lastMessageAt: Date | null; unreadByAdmin: number | null; unreadByClient: number | null };
type State = { thread: Thread; messages: Array<Record<string, unknown>> };

const h = vi.hoisted(() => ({ db: {} as Record<string, unknown> }));
vi.mock('@/db/client', () => ({ db: h.db }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'staff-1' })) }));
vi.mock('@/lib/portal-session', () => ({ getPortalSessionUser: vi.fn(async () => ({ id: 'user-1' })) }));
vi.mock('@/lib/portal/client', () => ({ findPortalClientId: vi.fn(async () => 'client-1') }));
vi.mock('@/lib/rate-limit-middleware', () => ({ rateLimited: () => (handler: unknown) => handler }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));

let state: State;
let failThreadUpdate: boolean;

/** The value a counter gets from its SQL. Only an increment of that same counter that survives an empty one is accepted. */
function counterValue(value: unknown, column: 'unread_by_admin' | 'unread_by_client', current: number | null) {
  if (!(value instanceof SQL)) return value;
  expect(new PgDialect().sqlToQuery(value).sql).toBe(`coalesce("message_threads"."${column}", 0) + 1`);
  return (current ?? 0) + 1;
}

/** Postgres `greatest` skips an empty value, so the first reply still sets the time. */
function latestTime(value: unknown, current: Date | null) {
  expect(value).toBeInstanceOf(SQL);
  const { sql, params } = new PgDialect().sqlToQuery(value as SQL);
  expect(sql).toBe('greatest("message_threads"."last_message_at", $1)');
  // The column's own format. A bare Date would be read in the server's time zone.
  expect(params[0]).toEqual(expect.stringMatching(/Z$/));
  const time = new Date(params[0] as string);
  return current && current > time ? current : time;
}

function connection(target: () => State) {
  return {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [target().thread] }) }) }),
    insert: () => ({ values: async (row: Record<string, unknown>) => { target().messages.push(row); } }),
    update: (table: unknown) => ({ set: (values: Record<string, unknown>) => ({ where: async () => {
      expect(table).toBe(messageThreads);
      if (failThreadUpdate) throw new Error('update failed');
      const { thread } = target();
      Object.assign(thread, values, {
        lastMessageAt: latestTime(values.lastMessageAt, thread.lastMessageAt),
        unreadByAdmin: 'unreadByAdmin' in values ? counterValue(values.unreadByAdmin, 'unread_by_admin', thread.unreadByAdmin) : thread.unreadByAdmin,
        unreadByClient: 'unreadByClient' in values ? counterValue(values.unreadByClient, 'unread_by_client', thread.unreadByClient) : thread.unreadByClient,
      });
    } }) }),
  };
}

const post = (url: string, body: object) => new NextRequest(url, { method: 'POST', body: JSON.stringify(body) });
const routes = [
  { who: 'client', counter: 'unreadByAdmin', other: 'unreadByClient',
    reply: async () => (await import('@/app/api/portal/messages/route')).POST(post('http://localhost/api/portal/messages', { thread_id: 'thread-1', content: 'Hello' })) },
  { who: 'staff', counter: 'unreadByClient', other: 'unreadByAdmin',
    reply: async () => (await import('@/app/api/workspace/messages/route')).POST(post('http://localhost/api/workspace/messages', { threadId: 'thread-1', content: 'Hello' })) },
] as const;

describe.each(routes)('a $who reply to an existing thread', ({ counter, other, reply }) => {
  beforeEach(() => {
    failThreadUpdate = false;
    state = { thread: { id: 'thread-1', clientId: 'client-1', status: 'closed', lastMessageAt: null, unreadByAdmin: 0, unreadByClient: 0 }, messages: [] };
    Object.assign(h.db, connection(() => state), {
      // Work on a copy that only replaces the saved rows when the whole callback succeeds.
      transaction: async (run: (tx: unknown) => Promise<unknown>) => {
        const draft: State = { thread: { ...state.thread }, messages: [...state.messages] };
        const result = await run(connection(() => draft));
        state = draft;
        return result;
      },
    });
  });

  it('adds one per reply, so two unread replies count as 2', async () => {
    expect((await reply()).status).toBe(200);
    expect((await reply()).status).toBe(200);

    expect(state.messages).toHaveLength(2);
    expect(state.thread).toMatchObject({ [counter]: 2, [other]: 0, status: 'open', lastMessageAt: expect.any(Date) });
  });

  it('counts from an empty counter', async () => {
    state.thread[counter] = null;
    await reply();
    expect(state.thread[counter]).toBe(1);
  });

  it('keeps the newest "last message" time when an older reply finishes last', async () => {
    const newer = new Date(Date.now() + 60_000);
    state.thread.lastMessageAt = newer;
    await reply();
    expect(state.thread.lastMessageAt).toEqual(newer);
    expect(state.thread[counter]).toBe(1);
  });

  it('gives the message and the thread the same time', async () => {
    await reply();
    expect(state.messages[0].createdAt).toEqual(state.thread.lastMessageAt);
  });

  it('saves nothing when the thread cannot be updated', async () => {
    failThreadUpdate = true;
    expect((await reply()).status).toBe(500);
    expect(state.messages).toEqual([]);
    expect(state.thread).toMatchObject({ [counter]: 0, status: 'closed', lastMessageAt: null });
  });
});
