import { clientArchivedResponse } from '@/lib/client-workspace/client-active';
import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { disputes } from '@/db/schema';
import { DECRYPTION_FAILED, readableLetterContent, readOptionalText } from '@/lib/db-encryption';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { buildLetterLintContextForDispute } from '@/lib/letter-lint-context';
import { rewriteLetter, type LetterTone, type RewriteMode } from '@/lib/letter-rewriter';
import { saveDisputeLetter } from '@/lib/dispute-letter-workflow';
import { logServerEvent } from '@/lib/server-logger';
import { loadEffectiveNegativeItems, type EffectiveNegativeItem } from '@/lib/report-view/effective-items';
import { ACCOUNT_NUMBER_UNREADABLE_BODY, AccountNumberUnreadableError } from '@/lib/disputes/account-number-refusal';
import { loadEffectiveAccountNumber } from '@/lib/disputes/effective-account-number';
import { dropPersonalIdentifiers, hasSignOff, keepEnclosureList, signRewrittenBody, splitRenderedLetter } from '@/lib/letter-rendering/render-generated-letter';
import { sensitiveLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';

interface RouteContext {
  params: Promise<{ id: string }>;
}

const MODES = new Set<RewriteMode>(['rewrite', 'tone', 'custom']);
const TONES = new Set<LetterTone>(['professional', 'concerned', 'annoyed', 'disappointed', 'demanding']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseReasonCodes(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every(item => typeof item === 'string') ? parsed : [];
  } catch {
    return [];
  }
}

/** The wizard and older rows spell it `personal`. */
function isPersonalInfoKind(kind: unknown): boolean {
  return kind === 'personal_info' || kind === 'personal';
}

/** True when the dispute covers a personal-info item, or nothing on record says it does not. */
function mayCoverPersonalInfo(dispute: { itemKind?: string | null; negativeItemId: string | null; letterContextSnapshot?: string | null }): boolean {
  const { itemKind } = dispute;
  if (isPersonalInfoKind(itemKind)) return true;

  let kinds: unknown[] = [];
  try {
    const snapshot: unknown = JSON.parse(dispute.letterContextSnapshot ?? 'null');
    if (isRecord(snapshot) && Array.isArray(snapshot.items)) {
      kinds = snapshot.items.map(item => isRecord(item) ? item.kind : undefined);
    }
  } catch {
    // An unreadable snapshot says nothing about what the letter covers.
  }
  if (kinds.some(isPersonalInfoKind)) return true;
  if (kinds.length > 0 && kinds.every(kind => typeof kind === 'string')) return false;
  return !dispute.negativeItemId && itemKind !== 'inquiry' && itemKind !== 'secondary_bureau';
}

async function postHandler(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('letters:write');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const { id } = await context.params;

  try {
    const rawBody: unknown = await request.json();
    if (!isRecord(rawBody)) return NextResponse.json({ error: 'Request body must be an object' }, { status: 400 });

    const modeValue = rawBody.mode;
    const mode = typeof modeValue === 'string' && MODES.has(modeValue as RewriteMode)
      ? modeValue as RewriteMode
      : null;
    if (!mode) return NextResponse.json({ error: 'mode must be rewrite, tone, or custom' }, { status: 400 });

    const toneValue = rawBody.tone;
    const tone = typeof toneValue === 'string' && TONES.has(toneValue as LetterTone)
      ? toneValue as LetterTone
      : undefined;
    if (mode === 'tone' && !tone) return NextResponse.json({ error: 'tone is required for tone mode' }, { status: 400 });

    const instruction = typeof rawBody.instruction === 'string' ? rawBody.instruction.trim() : undefined;
    const selectedText = typeof rawBody.selectedText === 'string' ? rawBody.selectedText : undefined;
    const expectedSelectedText = typeof rawBody.expectedSelectedText === 'string' ? rawBody.expectedSelectedText : selectedText;
    const selectionStart = typeof rawBody.selectionStart === 'number' && Number.isInteger(rawBody.selectionStart)
      ? rawBody.selectionStart
      : undefined;
    const selectionEnd = typeof rawBody.selectionEnd === 'number' && Number.isInteger(rawBody.selectionEnd)
      ? rawBody.selectionEnd
      : undefined;
    const expectedRevision = typeof rawBody.expectedRevision === 'number' ? rawBody.expectedRevision : undefined;
    const acknowledgeWarnings = rawBody.acknowledgeWarnings === true;

    const [dispute] = await db
      .select()
      .from(disputes)
      .where(eq(disputes.id, id))
      .limit(1);
    if (!dispute) return NextResponse.json({ error: 'Dispute not found' }, { status: 404 });
    const archived = await clientArchivedResponse(dispute.clientId);
    if (archived) return archived;
    let currentLetter: string | null;
    try {
      currentLetter = readableLetterContent(dispute.letterContent);
    } catch (error) {
      logServerEvent({ level: 'error', event: 'dispute-letter.rewrite.unreadable', resourceType: 'dispute_letter', resourceId: dispute.id, error });
      return NextResponse.json({ error: 'The saved letter cannot be read, so it cannot be rewritten. Restore an earlier version or write a full replacement.' }, { status: 422 });
    }
    if (!currentLetter?.trim()) return NextResponse.json({ error: 'This dispute does not have a letter to rewrite' }, { status: 400 });
    if (dispute.status === 'sent' || dispute.sentAt) {
      return NextResponse.json({ error: 'This letter has already been sent and cannot be rewritten. Start a new round instead.' }, { status: 409 });
    }

    // Personal-info values never reach the provider. A saved letter holds the real value, and staff can reword or
    // reformat it, so no replacement can prove it is gone: such a letter is edited by hand.
    if (mayCoverPersonalInfo(dispute)) {
      return NextResponse.json({ error: 'This letter disputes personal information, or what it covers cannot be checked, so it cannot be rewritten with AI. Edit it by hand.' }, { status: 422 });
    }

    let negativeItem: EffectiveNegativeItem | null = null;
    if (dispute.negativeItemId) {
      // An existing dispute's item: effective values, whatever its current disposition.
      const [item] = await loadEffectiveNegativeItems({ ids: [dispute.negativeItemId] }, { includeNotDisputing: true });
      negativeItem = item || null;
    }

    const storedAccountRead = readOptionalText(dispute.accountNumber);
    const lintContext = buildLetterLintContextForDispute({
      reasonCodes: parseReasonCodes(dispute.reasonCodes),
      storedCreditorName: dispute.creditorName,
      creditorName: negativeItem?.creditorName,
      originalCreditor: negativeItem?.originalCreditor,
      accountNumber: storedAccountRead.unreadable
        ? DECRYPTION_FAILED
        : storedAccountRead.value || await loadEffectiveAccountNumber(dispute.negativeItemId),
      bureau: dispute.bureau,
      letterContextSnapshot: dispute.letterContextSnapshot,
      escalationPath: dispute.escalationPath,
      methodology: dispute.methodology,
      disputeType: dispute.disputeType,
    });
    // The rewrite could not be saved (the lint has no creditor to check it against), so no AI call is made.
    if (lintContext.creditorUnverifiable) {
      return NextResponse.json({ error: 'The creditor on this letter cannot be read, so a rewrite cannot be checked. Correct the creditor name first.' }, { status: 422 });
    }
    if (lintContext.accountUnverifiable) {
      return NextResponse.json({ error: 'An account number on this letter cannot be read, so a rewrite cannot be checked. The dispute record must be repaired first.', code: ACCOUNT_NUMBER_UNREADABLE_BODY.code }, { status: 422 });
    }
    let selectedStart: number | undefined = selectionStart;
    let selectedEnd: number | undefined = selectionEnd;
    if ((selectedStart === undefined) !== (selectedEnd === undefined)) {
      return NextResponse.json({ error: 'selectionStart and selectionEnd must be provided together' }, { status: 400 });
    }
    if (selectedStart !== undefined && selectedEnd !== undefined) {
      if (selectedStart < 0 || selectedEnd <= selectedStart || selectedEnd > currentLetter.length) {
        return NextResponse.json({ error: 'Invalid letter selection' }, { status: 400 });
      }
      if (!expectedSelectedText || currentLetter.slice(selectedStart, selectedEnd) !== expectedSelectedText) {
        return NextResponse.json({ error: 'selection_conflict' }, { status: 409 });
      }
    } else if (selectedText) {
      const firstIndex = currentLetter.indexOf(selectedText);
      const secondIndex = firstIndex < 0 ? -1 : currentLetter.indexOf(selectedText, firstIndex + selectedText.length);
      if (firstIndex < 0 || secondIndex >= 0) return NextResponse.json({ error: 'selection_conflict' }, { status: 409 });
      selectedStart = firstIndex;
      selectedEnd = firstIndex + selectedText.length;
    }

    // The consumer header (address, DOB, SSN) is rendered by code and never
    // sent to the provider: rewrite only the body and keep the header as is.
    const rendered = splitRenderedLetter(currentLetter);
    const bodyStart = rendered ? rendered.header.length + 2 : 0;
    if (selectedStart !== undefined && selectedStart < bodyStart) {
      return NextResponse.json({ error: 'The letter header is rendered from the client profile and cannot be rewritten. Select text in the letter body.' }, { status: 400 });
    }

    const sourceText = selectedStart !== undefined && selectedEnd !== undefined
      ? currentLetter.slice(selectedStart, selectedEnd)
      : rendered?.body ?? currentLetter;
    const result = await rewriteLetter({
      currentLetter: sourceText,
      mode,
      tone,
      instruction,
      lintContext,
    });
    if (result.unavailable) {
      return NextResponse.json({ error: 'LLM letter rewriting is not configured' }, { status: 503 });
    }
    if (result.blocked) {
      const findings = result.findings;
      return NextResponse.json({ error: 'This rewrite references data that is not in the client file.', findings, attempts: result.attempts }, { status: 422 });
    }

    const splicedLetter = selectedStart !== undefined && selectedEnd !== undefined
      ? `${currentLetter.slice(0, selectedStart)}${result.letter}${currentLetter.slice(selectedEnd)}`
      : rendered ? `${rendered.header}\n\n${result.letter}` : result.letter;
    // The provider rewrote the signature when it rewrote the whole body or wrote a closing: it is signed once again.
    const resigned = selectedStart === undefined || hasSignOff(result.letter);
    const spliced = rendered ? splitRenderedLetter(splicedLetter) : null;
    let updatedLetter = splicedLetter;
    if (spliced) {
      const signed = resigned ? signRewrittenBody(spliced.header, spliced.body) : spliced.body;
      const body = keepEnclosureList(signed, rendered!.body);
      if (body !== spliced.body) updatedLetter = `${spliced.header}\n\n${body}`;
    } else {
      updatedLetter = keepEnclosureList(splicedLetter, currentLetter);
    }
    if (rendered && lintContext.nonBureau) updatedLetter = dropPersonalIdentifiers(updatedLetter);
    const saveResult = await saveDisputeLetter({
      disputeId: id,
      content: updatedLetter,
      source: mode === 'tone' ? 'ai_tone' : 'ai_rewrite',
      actorUserId: user.id,
      acknowledgeWarnings,
      expectedRevision,
      toneLabel: tone || null,
    });

    if (saveResult.kind === 'immutable') return NextResponse.json({ error: 'This letter is immutable' }, { status: 409 });
    if (saveResult.kind === 'conflict') return NextResponse.json({ error: 'conflict', ...saveResult }, { status: 409 });
    if (saveResult.kind === 'blocked') return NextResponse.json({ error: 'This rewrite references data that is not in the client file.', ...saveResult, attempts: result.attempts }, { status: 422 });
    if (saveResult.kind === 'warnings') return NextResponse.json({ error: 'needs_acknowledgement', letter: updatedLetter, ...saveResult, attempts: result.attempts }, { status: 409 });

    return NextResponse.json({ letter: saveResult.content, findings: saveResult.findings, revision: saveResult.revision, attempts: result.attempts });
  } catch (error) {
    if (error instanceof AccountNumberUnreadableError) {
      return NextResponse.json(ACCOUNT_NUMBER_UNREADABLE_BODY, { status: 422 });
    }
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.id.letter.rewrite.error', error: error });
    return NextResponse.json({ error: 'Failed to rewrite dispute letter' }, { status: 500 });
  }
}

export const POST = rateLimited(sensitiveLimiter)(postHandler);
