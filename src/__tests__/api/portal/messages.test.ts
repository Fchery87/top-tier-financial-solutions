import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { decrypt, isCiphertextValue } from '@/lib/encryption';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
  transaction: vi.fn(),
}));

const authMock = vi.hoisted(() => ({
  api: {
    getSession: vi.fn(),
  },
}));

vi.mock('@/db/client', () => ({
  db: dbMock,
}));
const portalClientMock = vi.hoisted(() => ({ findPortalClientId: vi.fn() }));
vi.mock('@/lib/portal/client', () => portalClientMock);

vi.mock('@/lib/auth', () => ({
  auth: authMock,
}));

vi.mock('next/headers', () => ({
  headers: vi.fn().mockResolvedValue(new Headers({ 'x-forwarded-for': '127.0.0.1' })),
}));

describe('POST /api/portal/messages', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
    portalClientMock.findPortalClientId.mockResolvedValue('client-1');
    authMock.api.getSession.mockResolvedValue({ user: { id: 'user-1', email: 'client@example.com' } });
  });

  it('creates a secure portal message thread for the authenticated client', async () => {
    const { POST } = await import('@/app/api/portal/messages/route');
    const threadValues = vi.fn().mockResolvedValue(undefined);
    const messageValues = vi.fn().mockResolvedValue(undefined);

    dbMock.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: 'client-1', userId: 'user-1' }]),
        }),
      }),
    });
    dbMock.insert
      .mockReturnValueOnce({ values: threadValues })
      .mockReturnValueOnce({ values: messageValues });

    const response = await POST(new NextRequest('http://localhost/api/portal/messages', {
      method: 'POST',
      body: JSON.stringify({
        subject: 'Question about next dispute round',
        content: 'Can you confirm what happens next?',
      }),
    }));
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.thread_id).toEqual(expect.any(String));
    expect(body.message_id).toEqual(expect.any(String));
    expect(threadValues).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'client-1',
      subject: 'Question about next dispute round',
      unreadByAdmin: 1,
      unreadByClient: 0,
    }));
    expect(messageValues).toHaveBeenCalledWith(expect.objectContaining({
      threadId: body.thread_id,
      senderId: 'user-1',
      senderType: 'client',
      content: expect.any(String),
      senderIpAddress: '127.0.0.1',
    }));
    const storedContent = (messageValues.mock.calls[0][0] as { content: string }).content;
    expect(isCiphertextValue(storedContent)).toBe(true);
    expect(storedContent).not.toContain('Can you confirm what happens next?');
    expect(decrypt(storedContent)).toBe('Can you confirm what happens next?');
  }, 30000);

  it.each([
    ['malformed JSON', '{'],
    ['empty content', { subject: 'Hi', content: '   ' }],
    ['non-text content', { subject: 'Hi', content: 42 }],
    ['over-long content', { subject: 'Hi', content: 'x'.repeat(10_001) }],
    ['an over-long subject', { subject: 'x'.repeat(201), content: 'Hello' }],
    ['unknown fields', { subject: 'Hi', content: 'Hello', client_id: 'client-2' }],
  ])('refuses %s with a 400 before touching the database', async (_label, body) => {
    const { POST } = await import('@/app/api/portal/messages/route');

    const response = await POST(new NextRequest('http://localhost/api/portal/messages', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }));

    expect(response.status).toBe(400);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it("cannot post into another client's thread: the thread lookup is scoped to the session's client", async () => {
    const { POST } = await import('@/app/api/portal/messages/route');
    const { headers } = await import('next/headers');
    vi.mocked(headers).mockResolvedValue(new Headers() as never);
    const { messageThreads } = await import('@/db/schema');
    // Threads are looked up by id AND the session's client id; a thread of another client matches no row.
    dbMock.select.mockImplementation(() => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => (table === messageThreads ? [] : [{ id: 'client-1', userId: 'user-1' }]),
        }),
      }),
    }));

    const response = await POST(new NextRequest('http://localhost/api/portal/messages', {
      method: 'POST',
      body: JSON.stringify({ thread_id: 'thread-of-client-2', content: 'Hello' }),
    }));

    expect(response.status).toBe(404);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });
});
