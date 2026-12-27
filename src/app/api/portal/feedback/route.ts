import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { findPortalClientId } from '@/lib/portal/client';
import { clientFeedback } from '@/db/schema';
import { eq, and, desc } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { logServerEvent } from '@/lib/server-logger';
import { getPortalSessionUser } from '@/lib/portal-session';
import { encryptUserText, readableOptionalTextOrNotice, UnreadableEncryptedInputError } from '@/lib/db-encryption';
import { isRefusedUserText, PLAIN_TEXT_INPUT_ERROR } from '@/lib/request-validation';

async function getAuthenticatedUser() {
  return getPortalSessionUser();
}

export async function GET(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const context = request.nextUrl.searchParams.get('context') || undefined;

  try {
    const clientId = await findPortalClientId(user.id);

    if (!clientId) {
      return NextResponse.json({ feedback: [] });
    }

    const baseWhere = eq(clientFeedback.clientId, clientId);
    const whereClause = context
      ? and(baseWhere, eq(clientFeedback.context, context))
      : baseWhere;

    const rows = await db
      .select()
      .from(clientFeedback)
      .where(whereClause)
      .orderBy(desc(clientFeedback.createdAt));

    return NextResponse.json({
      feedback: rows.map((f) => ({
        id: f.id,
        context: f.context,
        rating: f.rating,
        comment: readableOptionalTextOrNotice(f.comment),
        created_at: f.createdAt?.toISOString() || null,
      })),
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.feedback.error', error: error });
    return NextResponse.json(
      { error: 'Failed to fetch feedback' },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await request.json();
    const context = (body.context as string | undefined) || 'portal_overall';
    const ratingValue = body.rating as number | undefined;
    const comment = (body.comment as string | null | undefined) ?? null;

    if (typeof ratingValue !== 'number' || Number.isNaN(ratingValue)) {
      return NextResponse.json({ error: 'Rating is required' }, { status: 400 });
    }

    const rating = Math.round(ratingValue);
    if (rating < 1 || rating > 5) {
      return NextResponse.json({ error: 'Rating must be between 1 and 5' }, { status: 400 });
    }
    if (isRefusedUserText(comment)) {
      return NextResponse.json({ error: PLAIN_TEXT_INPUT_ERROR }, { status: 400 });
    }

    const clientId = await findPortalClientId(user.id);

    if (!clientId) {
      return NextResponse.json({ error: 'Client profile not found' }, { status: 404 });
    }

    const now = new Date();
    const id = randomUUID();

    await db.insert(clientFeedback).values({
      id,
      clientId: clientId,
      context,
      rating,
      comment: encryptUserText(comment),
      createdAt: now,
    });

    return NextResponse.json({
      id,
      context,
      rating,
      comment,
      created_at: now.toISOString(),
    }, { status: 201 });
  } catch (error) {
    if (error instanceof UnreadableEncryptedInputError) {
      return NextResponse.json({ error: 'Invalid feedback comment' }, { status: 400 });
    }
    logServerEvent({ level: 'error', event: 'server.app.api.portal.feedback.error', error: error });
    return NextResponse.json(
      { error: 'Failed to submit feedback' },
      { status: 500 },
    );
  }
}
