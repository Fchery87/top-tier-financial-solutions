import { randomUUID } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { findPortalClientId } from '@/lib/portal/client';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { messages, messageThreads } from '@/db/schema';
import { headers } from 'next/headers';
import { logServerEvent } from '@/lib/server-logger';
import { getPortalSessionUser } from '@/lib/portal-session';
import { noEncryptedInput, readJsonBody } from '@/lib/request-validation';
import { userLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';
import { encryptRequiredUserText, readableTextOrFallback, UNREADABLE_MESSAGE_TEXT, UnreadableEncryptedInputError } from '@/lib/db-encryption';
import { z } from 'zod';

const messageSchema = z.object({
  thread_id: z.string().trim().min(1).max(128).optional(),
  subject: z.string().trim().min(1).max(200).optional(),
  content: noEncryptedInput(z.string().trim().min(1).max(10_000)),
}).strict();

async function getAuthenticatedUser() {
  return getPortalSessionUser();
}

async function getAuthenticatedClient(userId: string) {
  const id = await findPortalClientId(userId);
  return id ? { id } : null;
}

function getIpAddress(headersList: Headers) {
  return headersList.get('x-forwarded-for') || headersList.get('x-real-ip') || 'unknown';
}

export async function GET(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const client = await getAuthenticatedClient(user.id);
    if (!client) {
      return NextResponse.json({ threads: [] });
    }

    const threadId = request.nextUrl.searchParams.get('thread_id');

    if (threadId) {
      const [thread] = await db
        .select()
        .from(messageThreads)
        .where(and(eq(messageThreads.id, threadId), eq(messageThreads.clientId, client.id)))
        .limit(1);

      if (!thread) {
        return NextResponse.json({ error: 'Thread not found' }, { status: 404 });
      }

      const threadMessages = await db
        .select({
          id: messages.id,
          thread_id: messages.threadId,
          sender_type: messages.senderType,
          content: messages.content,
          is_read: messages.isRead,
          created_at: messages.createdAt,
        })
        .from(messages)
        .where(eq(messages.threadId, threadId))
        .orderBy(messages.createdAt);

      await db
        .update(messages)
        .set({ isRead: true, readAt: new Date() })
        .where(and(
          eq(messages.threadId, threadId),
          eq(messages.senderType, 'admin'),
          eq(messages.isRead, false),
        ));

      await db
        .update(messageThreads)
        .set({ unreadByClient: 0, updatedAt: new Date() })
        .where(eq(messageThreads.id, threadId));

      return NextResponse.json({
        thread: {
          id: thread.id,
          subject: thread.subject,
          status: thread.status,
          last_message_at: thread.lastMessageAt?.toISOString() || null,
          unread_by_client: thread.unreadByClient,
          created_at: thread.createdAt?.toISOString() || null,
        },
        messages: threadMessages.map((message) => ({
          ...message,
          content: readableTextOrFallback(message.content, UNREADABLE_MESSAGE_TEXT),
          created_at: message.created_at?.toISOString() || null,
        })),
      });
    }

    const threads = await db
      .select()
      .from(messageThreads)
      .where(eq(messageThreads.clientId, client.id))
      .orderBy(messageThreads.lastMessageAt);

    return NextResponse.json({
      threads: threads.map((thread) => ({
        id: thread.id,
        subject: thread.subject,
        status: thread.status,
        last_message_at: thread.lastMessageAt?.toISOString() || null,
        unread_by_client: thread.unreadByClient,
        created_at: thread.createdAt?.toISOString() || null,
      })),
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.messages.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch messages' }, { status: 500 });
  }
}

async function postHandler(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsed = await readJsonBody(request, messageSchema);
  if (parsed.kind !== 'valid') {
    return NextResponse.json({ error: 'Write a message (up to 10,000 characters) and a subject (up to 200).' }, { status: 400 });
  }
  const { thread_id: threadId, subject, content } = parsed.data;

  try {

    const client = await getAuthenticatedClient(user.id);
    if (!client) {
      return NextResponse.json({ error: 'Client profile not found' }, { status: 404 });
    }

    const headersList = await headers();
    const senderIpAddress = getIpAddress(headersList);
    const now = new Date();

    if (threadId) {
      const [thread] = await db
        .select()
        .from(messageThreads)
        .where(and(eq(messageThreads.id, threadId), eq(messageThreads.clientId, client.id)))
        .limit(1);

      if (!thread) {
        return NextResponse.json({ error: 'Thread not found' }, { status: 404 });
      }

      const encryptedContent = encryptRequiredUserText(content, 'message');
      const messageId = randomUUID();
      // Saved together, so the counter and "last message" time always match the messages.
      await db.transaction(async (tx) => {
        await tx.insert(messages).values({
          id: messageId,
          threadId,
          senderId: user.id,
          senderType: 'client',
          content: encryptedContent,
          isRead: false,
          senderIpAddress,
          createdAt: now,
        });

        await tx
          .update(messageThreads)
          .set({
            // Replies can finish out of order, so the time never moves back.
            lastMessageAt: sql`greatest(${messageThreads.lastMessageAt}, ${sql.param(now, messageThreads.lastMessageAt)})`,
            unreadByAdmin: sql`coalesce(${messageThreads.unreadByAdmin}, 0) + 1`,
            status: 'open',
            updatedAt: now,
          })
          .where(eq(messageThreads.id, threadId));
      });

      return NextResponse.json({ message_id: messageId });
    }

    if (!subject) {
      return NextResponse.json({ error: 'Subject is required for a new thread' }, { status: 400 });
    }

    const encryptedContent = encryptRequiredUserText(content, 'message');
    const newThreadId = randomUUID();
    const messageId = randomUUID();

    await db.transaction(async (tx) => {
      await tx.insert(messageThreads).values({
        id: newThreadId,
        clientId: client.id,
        subject,
        status: 'open',
        lastMessageAt: now,
        unreadByAdmin: 1,
        unreadByClient: 0,
        createdAt: now,
        updatedAt: now,
      });

      await tx.insert(messages).values({
        id: messageId,
        threadId: newThreadId,
        senderId: user.id,
        senderType: 'client',
        content: encryptedContent,
        isRead: false,
        senderIpAddress,
        createdAt: now,
      });
    });

    return NextResponse.json({ thread_id: newThreadId, message_id: messageId }, { status: 201 });
  } catch (error) {
    if (error instanceof UnreadableEncryptedInputError) {
      return NextResponse.json({ error: 'Invalid message content' }, { status: 400 });
    }
    logServerEvent({ level: 'error', event: 'server.app.api.portal.messages.error', error: error });
    return NextResponse.json({ error: 'Failed to send message' }, { status: 500 });
  }
}

export const POST = rateLimited(userLimiter)(postHandler);
