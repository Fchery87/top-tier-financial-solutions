import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { reviewClientDocument } from '@/lib/client-documents/review';
import { noEncryptedInput, PLAIN_TEXT_INPUT_ERROR } from '@/lib/request-validation';
import { logServerEvent } from '@/lib/server-logger';

const reviewBodySchema = z.object({
  decision: z.enum(['accept', 'reject']),
  reason: noEncryptedInput(z.string().max(2_000).nullish()),
});

type RouteContext = { params: Promise<{ id: string; documentId: string }> };

export async function POST(request: NextRequest, context: RouteContext) {
  const adminUser = await requireCapability('clients:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }
  const { id, documentId } = await context.params;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const parsed = reviewBodySchema.safeParse(raw);
  if (!parsed.success) {
    const encryptedIssue = parsed.error.issues.find((issue) => issue.message === PLAIN_TEXT_INPUT_ERROR);
    return NextResponse.json({ error: encryptedIssue ? PLAIN_TEXT_INPUT_ERROR : 'decision must be accept or reject' }, { status: 400 });
  }

  try {
    const outcome = await reviewClientDocument({
      clientId: id,
      documentId,
      decision: parsed.data.decision,
      reason: parsed.data.reason ?? null,
      actorUserId: adminUser.id,
      now: new Date(),
    });
    if (outcome.result === 'rejected') {
      return NextResponse.json({ error: outcome.error, code: outcome.code }, { status: outcome.status });
    }
    return NextResponse.json({ id: documentId, review_status: outcome.reviewStatus });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.documents.review.error', error });
    return NextResponse.json({ error: 'Failed to review document' }, { status: 500 });
  }
}
