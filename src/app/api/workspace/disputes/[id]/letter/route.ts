import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { noEncryptedInput, readJsonBody } from '@/lib/request-validation';
import { saveDisputeLetter } from '@/lib/dispute-letter-workflow';
import { desc, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { decryptDisputeData, readableLetterContent, readOptionalText } from '@/lib/db-encryption';
import { draftHistoryIssueMessage } from '@/lib/disputes/draft-history-freshness';
import { loadDisputeOriginalCreditor } from '@/lib/disputes/original-creditor';
import { disputeLetterLibrary, disputeLetterRevisions, disputes } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { buildLetterLintContextForDispute } from '@/lib/letter-lint-context';
import { lintGeneratedLetter } from '@/lib/letter-lint';
import { logServerEvent } from '@/lib/server-logger';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { clientArchivedResponse } from '@/lib/client-workspace/client-active';

interface RouteContext {
  params: Promise<{ id: string }>;
}

const editSchema = z.strictObject({
  letterContent: noEncryptedInput(z.string().min(1).max(100_000)),
  expectedRevision: z.number().int().nonnegative().optional(),
  acknowledgeWarnings: z.boolean().default(false),
});

export async function PUT(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('disputes:write');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const body = await readJsonBody(request, editSchema);
  if (body.kind !== 'valid') return NextResponse.json({ error: 'Invalid letter edit' }, { status: 400 });
  const { id } = await context.params;
  try {
    const [existing] = await db.select({ clientId: disputes.clientId }).from(disputes).where(eq(disputes.id, id)).limit(1);
    if (!existing) return NextResponse.json({ error: 'Dispute not found' }, { status: 404 });
    const archived = await clientArchivedResponse(existing.clientId);
    if (archived) return archived;
    const result = await saveDisputeLetter({
      disputeId: id, actorUserId: user.id, source: 'manual', content: body.data.letterContent,
      expectedRevision: body.data.expectedRevision, acknowledgeWarnings: body.data.acknowledgeWarnings,
    });
    switch (result.kind) {
      case 'saved': return NextResponse.json({ revision: result.revision, updated_at: result.updatedAt, findings: result.findings });
      case 'immutable': return NextResponse.json({ error: 'This letter is immutable' }, { status: 409 });
      case 'conflict': return NextResponse.json({ error: 'conflict', current_revision: result.currentRevision }, { status: 409 });
      case 'warnings': return NextResponse.json({ error: 'needs_acknowledgement', findings: result.findings }, { status: 409 });
      case 'blocked': return NextResponse.json({ error: 'Letter blocked', findings: result.findings }, { status: 422 });
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'Dispute not found') {
      return NextResponse.json({ error: 'Dispute not found' }, { status: 404 });
    }
    logServerEvent({
      level: 'error', event: 'dispute-letter.save.failed', actorUserId: user.id, resourceId: id,
      resourceType: 'dispute_letter', requestId: request.headers.get('x-request-id') ?? 'unavailable',
      route: request.nextUrl.pathname, method: request.method, status: 500, error,
    });
    return NextResponse.json({ error: 'Unable to save letter' }, { status: 500 });
  }
}

function parseJsonObject(value: string | null): Record<string, unknown> | unknown[] | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> | unknown[] : null;
  } catch {
    return null;
  }
}

function parseReasonCodes(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((code): code is string => typeof code === 'string') ? parsed : [];
  } catch {
    return [];
  }
}

export async function GET(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('disputes:read');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const { id } = await context.params;
  try {
    const [dispute] = await db.select().from(disputes).where(eq(disputes.id, id)).limit(1);
    if (!dispute) return NextResponse.json({ error: 'Dispute not found' }, { status: 404 });

    await recordSensitiveRead(db, {
      kind: 'dispute_letter',
      actorUserId: user.id,
      disputeId: dispute.id,
      route: request.nextUrl.pathname,
      requestId: request.headers.get('x-request-id') ?? 'unavailable',
    });

    const revisions = await db
      .select()
      .from(disputeLetterRevisions)
      .where(eq(disputeLetterRevisions.disputeId, id))
      .orderBy(desc(disputeLetterRevisions.revision));
    const library = dispute.letterTemplateId
      ? (await db.select().from(disputeLetterLibrary).where(eq(disputeLetterLibrary.id, dispute.letterTemplateId)).limit(1))[0] || null
      : null;
    let letterContent: string | null = null;
    let letterUnreadable = false;
    try {
      letterContent = readableLetterContent(dispute.letterContent) || '';
    } catch (error) {
      letterUnreadable = true;
      logServerEvent({
        level: 'error',
        event: 'dispute-letter.current.unreadable',
        requestId: request.headers.get('x-request-id') ?? 'unavailable',
        route: request.nextUrl.pathname,
        method: request.method,
        actorUserId: user.id,
        resourceType: 'dispute_letter',
        resourceId: dispute.id,
        error,
      });
    }
    const decryptedRevisions = revisions.map((revision) => {
      try {
        return {
          ...revision,
          content: readableLetterContent(revision.content) ?? '',
          contentUnreadable: false,
        };
      } catch (error) {
        logServerEvent({
          level: 'error',
          event: 'dispute-letter.revision.unreadable',
          requestId: request.headers.get('x-request-id') ?? 'unavailable',
          route: request.nextUrl.pathname,
          method: request.method,
          actorUserId: user.id,
          resourceType: 'dispute_letter_revision',
          resourceId: revision.id,
          error,
        });
        return {
          ...revision,
          content: null as string | null,
          contentUnreadable: true,
        };
      }
    });
    const lint = letterContent === null ? { findings: [], blocked: false } : lintGeneratedLetter(letterContent, buildLetterLintContextForDispute({
      reasonCodes: parseReasonCodes(dispute.reasonCodes),
      storedCreditorName: dispute.creditorName,
      originalCreditor: await loadDisputeOriginalCreditor(dispute),
      accountNumber: dispute.accountNumber ? (decryptDisputeData({ accountNumber: dispute.accountNumber }).accountNumber as string | null) : dispute.accountNumber,
      bureau: dispute.bureau,
      letterContextSnapshot: dispute.letterContextSnapshot,
      escalationPath: dispute.escalationPath,
      methodology: dispute.methodology,
      disputeType: dispute.disputeType,
    }));

    // A letter that has not gone out may rest on history that changed since: staff are told before they copy or send it.
    const historyIssue = dispute.status === 'sent' || dispute.sentAt ? null : await draftHistoryIssueMessage(db, dispute);

    const latestRevision = decryptedRevisions[0] || null;
    return NextResponse.json({
      dispute_id: dispute.id,
      content: letterContent,
      content_unreadable: letterUnreadable,
      history_issue: historyIssue,
      current_revision: latestRevision?.revision || 0,
      immutable_reason: dispute.status === 'sent' || dispute.sentAt
        ? 'This dispute has been sent and its letter is immutable.'
        : null,
      lint,
      library: library ? {
        id: library.id,
        name: library.name,
        methodology: library.methodology,
        target_recipient: library.targetRecipient,
        rationale: parseJsonObject(latestRevision?.generationMetadata || null),
      } : null,
      revisions: decryptedRevisions.map((revision) => ({
        id: revision.id,
        revision: revision.revision,
        source: revision.source,
        tone_label: revision.toneLabel,
        warnings_acknowledged: revision.warningsAcknowledged,
        acknowledged_by: revision.acknowledgedBy,
        created_by: revision.createdBy,
        created_at: revision.createdAt?.toISOString() || null,
        content: revision.content,
        content_unreadable: revision.contentUnreadable,
        lint_findings: parseJsonObject(readOptionalText(revision.lintFindings).value),
        lint_findings_unreadable: readOptionalText(revision.lintFindings).unreadable,
        generation_metadata: parseJsonObject(revision.generationMetadata),
      })),
      user_id: user.id,
    });
  } catch (error) {
    logServerEvent({
      level: 'error',
      event: 'dispute-letter.read.failed',
      requestId: request.headers.get('x-request-id') ?? 'unavailable',
      route: request.nextUrl.pathname,
      method: request.method,
      status: 500,
      actorUserId: user.id,
      resourceType: 'dispute_letter',
      resourceId: id,
      error,
    });
    return NextResponse.json({ error: 'Failed to load letter state' }, { status: 500 });
  }
}
