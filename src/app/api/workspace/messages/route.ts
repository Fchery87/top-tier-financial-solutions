import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { messageThreads, messages, clients, user } from '@/db/schema';
import { eq, desc, sql, and } from 'drizzle-orm';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { headers } from 'next/headers';
import { logServerEvent } from '@/lib/server-logger';
import { parsePagination } from '@/lib/pagination';
import { decryptClientName } from '@/lib/client-display-identity';
import { encryptRequiredUserText, readableTextOrFallback, UNREADABLE_MESSAGE_TEXT, UnreadableEncryptedInputError } from '@/lib/db-encryption';
import { isRefusedUserText, PLAIN_TEXT_INPUT_ERROR } from '@/lib/request-validation';

// GET - List message threads or messages in a thread
export async function GET(request: NextRequest) {
  try {
    const adminUser = await requireCapability('messages:read');
    if (!adminUser) {
      return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    }

    const { searchParams } = new URL(request.url);
    const threadId = searchParams.get('thread_id');
    const clientId = searchParams.get('client_id');
    const { page, limit, offset } = parsePagination(searchParams, { defaultLimit: 20 });

    if (threadId) {
      // Get messages in a thread
      const thread = await db
        .select()
        .from(messageThreads)
        .where(eq(messageThreads.id, threadId))
        .limit(1);

      if (!thread.length) {
        return NextResponse.json({ error: 'Thread not found' }, { status: 404 });
      }

      const threadMessages = await db
        .select({
          id: messages.id,
          thread_id: messages.threadId,
          sender_id: messages.senderId,
          sender_type: messages.senderType,
          content: messages.content,
          is_read: messages.isRead,
          read_at: messages.readAt,
          created_at: messages.createdAt,
          sender_name: user.name,
        })
        .from(messages)
        .leftJoin(user, eq(messages.senderId, user.id))
        .where(eq(messages.threadId, threadId))
        .orderBy(messages.createdAt);

      // Mark messages as read by admin
      await db
        .update(messages)
        .set({ isRead: true, readAt: new Date() })
        .where(and(
          eq(messages.threadId, threadId),
          eq(messages.senderType, 'client'),
          eq(messages.isRead, false)
        ));

      // Reset admin unread count
      await db
        .update(messageThreads)
        .set({ unreadByAdmin: 0 })
        .where(eq(messageThreads.id, threadId));

      return NextResponse.json({
        thread: thread[0],
        messages: threadMessages.map((message) => ({
          ...message,
          content: readableTextOrFallback(message.content, UNREADABLE_MESSAGE_TEXT),
        })),
      });
    } else {
      // List threads
      let baseQuery = db
        .select({
          id: messageThreads.id,
          client_id: messageThreads.clientId,
          subject: messageThreads.subject,
          status: messageThreads.status,
          last_message_at: messageThreads.lastMessageAt,
          unread_by_admin: messageThreads.unreadByAdmin,
          unread_by_client: messageThreads.unreadByClient,
          created_at: messageThreads.createdAt,
          client_first_name: clients.firstName,
          client_last_name: clients.lastName,
          client_email: clients.email,
        })
        .from(messageThreads)
        .leftJoin(clients, eq(messageThreads.clientId, clients.id))
        .orderBy(desc(messageThreads.lastMessageAt))
        .limit(limit)
        .offset(offset);

      if (clientId) {
        baseQuery = baseQuery.where(eq(messageThreads.clientId, clientId)) as typeof baseQuery;
      }

      const items = (await baseQuery).map(({ client_first_name, client_last_name, ...item }) => ({
        ...item,
        client_name: decryptClientName(client_first_name, client_last_name).fullName,
      }));

      // Get total unread count
      const unreadResult = await db
        .select({ total: sql<number>`COALESCE(SUM(unread_by_admin), 0)` })
        .from(messageThreads);

      return NextResponse.json({
        items,
        total_unread: Number(unreadResult[0].total),
        page,
        limit,
      });
    }
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.messages.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch messages' }, { status: 500 });
  }
}

// POST - Create new thread or send message
export async function POST(request: NextRequest) {
  try {
    const adminUser = await requireCapability('messages:write');
    if (!adminUser) {
      return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    }

    const body = await request.json();
    const { threadId, clientId, subject, content } = body;

    if (typeof content !== 'string' || !content.trim()) {
      return NextResponse.json(
        { error: threadId ? 'Content is required' : 'Client ID, subject, and content are required' },
        { status: 400 },
      );
    }
    if (isRefusedUserText(content)) {
      return NextResponse.json({ error: PLAIN_TEXT_INPUT_ERROR }, { status: 400 });
    }
    const encryptedContent = encryptRequiredUserText(content, 'message');

    const headersList = await headers();
    const ipAddress = headersList.get('x-forwarded-for') || headersList.get('x-real-ip') || 'unknown';

    if (threadId) {
      // Send message to existing thread
      const thread = await db
        .select()
        .from(messageThreads)
        .where(eq(messageThreads.id, threadId))
        .limit(1);

      if (!thread.length) {
        return NextResponse.json({ error: 'Thread not found' }, { status: 404 });
      }

      const messageId = crypto.randomUUID();
      const now = new Date();
      // Saved together, so the counter and "last message" time always match the messages.
      await db.transaction(async (tx) => {
        await tx.insert(messages).values({
          id: messageId,
          threadId,
          senderId: adminUser.id,
          senderType: 'admin',
          content: encryptedContent,
          isRead: false,
          senderIpAddress: ipAddress,
          createdAt: now,
        });

        await tx
          .update(messageThreads)
          .set({
            // Replies can finish out of order, so the time never moves back.
            lastMessageAt: sql`greatest(${messageThreads.lastMessageAt}, ${sql.param(now, messageThreads.lastMessageAt)})`,
            unreadByClient: sql`coalesce(${messageThreads.unreadByClient}, 0) + 1`,
            status: 'open',
            updatedAt: now,
          })
          .where(eq(messageThreads.id, threadId));
      });

      return NextResponse.json({ id: messageId, message: 'Message sent successfully' });
    } else {
      // Create new thread
      if (!clientId || !subject) {
        return NextResponse.json({ error: 'Client ID, subject, and content are required' }, { status: 400 });
      }

      // Verify client exists
      const client = await db
        .select()
        .from(clients)
        .where(eq(clients.id, clientId))
        .limit(1);

      if (!client.length) {
        return NextResponse.json({ error: 'Client not found' }, { status: 404 });
      }

      const newThreadId = crypto.randomUUID();
      const messageId = crypto.randomUUID();
      const now = new Date();
      await db.transaction(async (tx) => {
        await tx.insert(messageThreads).values({
          id: newThreadId,
          clientId,
          subject,
          status: 'open',
          lastMessageAt: now,
          unreadByClient: 1,
          unreadByAdmin: 0,
        });

        await tx.insert(messages).values({
          id: messageId,
          threadId: newThreadId,
          senderId: adminUser.id,
          senderType: 'admin',
          content: encryptedContent,
          isRead: false,
          senderIpAddress: ipAddress,
        });
      });

      return NextResponse.json({ 
        threadId: newThreadId, 
        messageId, 
        message: 'Thread created and message sent successfully' 
      });
    }
  } catch (error) {
    if (error instanceof UnreadableEncryptedInputError) {
      return NextResponse.json({ error: 'Invalid message content' }, { status: 400 });
    }
    logServerEvent({ level: 'error', event: 'server.app.api.admin.messages.error', error: error });
    return NextResponse.json({ error: 'Failed to send message' }, { status: 500 });
  }
}
