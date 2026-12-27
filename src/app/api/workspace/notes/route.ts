import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { clientNotes, clients } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { logServerEvent } from '@/lib/server-logger';
import { parsePagination } from '@/lib/pagination';
import { loadClientNotesFor } from '@/lib/client-workspace/loaders';
import { encryptRequiredUserText, UnreadableEncryptedInputError } from '@/lib/db-encryption';
import { hasDisallowedEncryptedInput, PLAIN_TEXT_INPUT_ERROR } from '@/lib/request-validation';

export async function GET(request: NextRequest) {
  const adminUser = await requireCapability('clients:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const searchParams = request.nextUrl.searchParams;
  const { page, limit, offset } = parsePagination(searchParams, { defaultLimit: 20 });
  const clientId = searchParams.get('client_id');

  // SECURITY: client_id is required to prevent cross-client data exposure
  if (!clientId) {
    return NextResponse.json(
      { error: 'client_id is required' },
      { status: 400 }
    );
  }

  try {
    const { items, total } = await loadClientNotesFor(clientId, { limit, offset });
    return NextResponse.json({ items, total, page, limit });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.notes.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch notes' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const adminUser = await requireCapability('clients:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  try {
    const body = await request.json();
    const { client_id, content } = body;

    if (!client_id) {
      return NextResponse.json({ error: 'Client ID is required' }, { status: 400 });
    }

    if (!content || typeof content !== 'string' || !content.trim()) {
      return NextResponse.json({ error: 'Content is required' }, { status: 400 });
    }
    if (hasDisallowedEncryptedInput(content)) {
      return NextResponse.json({ error: PLAIN_TEXT_INPUT_ERROR }, { status: 400 });
    }

    // Verify client exists
    const clientExists = await db
      .select({ id: clients.id })
      .from(clients)
      .where(eq(clients.id, client_id))
      .limit(1);

    if (clientExists.length === 0) {
      return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    }

    const id = randomUUID();
    const now = new Date();
    const trimmed = content.trim();

    await db.insert(clientNotes).values({
      id,
      clientId: client_id,
      authorId: adminUser.id,
      content: encryptRequiredUserText(trimmed, 'client note'),
      createdAt: now,
      updatedAt: now,
    });

    return NextResponse.json({
      id,
      client_id,
      author_id: adminUser.id,
      content: trimmed,
      created_at: now.toISOString(),
    }, { status: 201 });
  } catch (error) {
    if (error instanceof UnreadableEncryptedInputError) {
      return NextResponse.json({ error: 'Invalid note content' }, { status: 400 });
    }
    logServerEvent({ level: 'error', event: 'server.app.api.admin.notes.error', error: error });
    return NextResponse.json({ error: 'Failed to create note' }, { status: 500 });
  }
}
