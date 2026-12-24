import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { db } from '@/db/client';
import { requireCapability } from '@/lib/admin-session';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { listLetterTargets, recordLetterProof } from '@/lib/deletion-charge-store';
import { refuseUnreliableEvidence } from '@/lib/billing-evidence';
import { validateProofFile } from '@/lib/deletion-proof-file';
import { contentMatchesDeclaredType } from '@/lib/client-documents/file-safety';
import { readFormData, requiredFile } from '@/lib/request-validation';
import { requestIp } from '@/app/api/workspace/billing/invoices/ledger-response';
import { uploadLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';

type RouteContext = { params: Promise<{ id: string }> };

const itemsSchema = z.array(z.object({
  disputeId: z.string().min(1),
  negativeItemId: z.string().min(1).optional(),
  bureau: z.enum(['transunion', 'experian', 'equifax']).optional(),
})).min(1).max(200);
const bad = (error: string) => NextResponse.json({ error }, { status: 400 });

/** The accounts and bureaus a results letter can prove were removed. */
export async function GET(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('billing:client');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const engagementId = new URL(request.url).searchParams.get('engagementId')?.trim();
  if (!engagementId) return bad('engagementId is required');
  const { id: clientId } = await context.params;
  const outcome = await listLetterTargets({ clientId, engagementId }).catch(refuseUnreliableEvidence);
  if (outcome.result === 'rejected') return NextResponse.json({ code: outcome.code, error: outcome.error }, { status: outcome.status });
  // Decrypted creditor names and masked account numbers: audited like the client record they come from.
  await recordSensitiveRead(db, { kind: 'client_record', actorUserId: user.id, clientId, requestId: request.headers.get('x-request-id') ?? 'unavailable', route: request.nextUrl.pathname });
  return NextResponse.json({ items: outcome.items, missingSendDate: outcome.missingSendDate, underReview: outcome.underReview, unreadable: outcome.unreadable });
}

async function postHandler(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('billing:client');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const form = await readFormData(request);
  if (form.kind !== 'valid') return bad('Invalid upload form');
  const fileResult = requiredFile(form.data, 'file');
  if (fileResult.kind !== 'valid') return bad('No file provided');
  const file = fileResult.data;

  const engagementId = form.data.get('engagementId');
  if (typeof engagementId !== 'string' || !engagementId.trim()) return bad('engagementId is required');

  const rawItems = form.data.get('items');
  let items: z.infer<typeof itemsSchema> | null = null;
  if (typeof rawItems === 'string') {
    try {
      const parsed = itemsSchema.safeParse(JSON.parse(rawItems));
      if (parsed.success) items = parsed.data;
    } catch {
      items = null;
    }
  }
  if (!items) return bad('Pick at least one item the letter covers');

  const fileCheck = validateProofFile({ name: file.name, type: file.type, size: file.size });
  if (!fileCheck.ok) return bad(fileCheck.error);
  // The browser-declared type is not trusted: the leading bytes must match it.
  const buffer = Buffer.from(await file.arrayBuffer());
  if (!contentMatchesDeclaredType(buffer, file.type)) return bad('The file content does not match its type.');

  const { id: clientId } = await context.params;
  const outcome = await recordLetterProof({
    clientId,
    engagementId: engagementId.trim(),
    file: { buffer, name: file.name, type: file.type },
    items,
    actorUserId: user.id,
    ipAddress: requestIp(request.headers),
    now: new Date(),
  }).catch(refuseUnreliableEvidence);
  if (outcome.result === 'rejected') return NextResponse.json({ code: outcome.code, error: outcome.error }, { status: outcome.status });
  return NextResponse.json({ created: outcome.created, needsReview: outcome.needsReview, skipped: outcome.skipped }, { status: 201 });
}

export const POST = rateLimited(uploadLimiter)(postHandler);
