import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { maskCorrectionValues } from '@/lib/account-mask';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { loadCorrections, saveCorrection } from '@/lib/report-view/corrections-store';
import { noEncryptedInput } from '@/lib/request-validation';
import { logServerEvent } from '@/lib/server-logger';

const saveSchema = z.object({
  creditReportId: z.string().min(1),
  targetKind: z.enum(['credit_account', 'negative_item']),
  targetId: z.string().min(1),
  field: z.string().min(1).max(64),
  value: noEncryptedInput(z.string().max(200).nullable()),
  reason: noEncryptedInput(z.string().max(2000)),
}).strict();

/** Corrections recorded for one of the client's reports (?creditReportId=). */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const adminUser = await requireCapability('disputes:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }
  const { id: clientId } = await params;
  const creditReportId = request.nextUrl.searchParams.get('creditReportId');
  if (!creditReportId) return NextResponse.json({ error: 'creditReportId is required' }, { status: 400 });

  try {
    const corrections = await loadCorrections(clientId, creditReportId);
    return NextResponse.json({ corrections: corrections.map(maskCorrectionValues) });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.corrections.get.error', error });
    return NextResponse.json({ error: 'Failed to load corrections' }, { status: 500 });
  }
}

/** Saves a staff correction on top of a parsed value. The parsed value is never changed. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }
  const { id: clientId } = await params;

  const body = await request.json().catch(() => null);
  const parsed = saveSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, { status: 400 });
  }

  try {
    const result = await saveCorrection({ ...parsed.data, clientId, actorUserId: adminUser.id, now: new Date() });
    if (result.result === 'rejected') {
      return NextResponse.json({ error: result.error, code: result.code }, { status: result.status });
    }
    return NextResponse.json({ id: result.id }, { status: 201 });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.corrections.post.error', error });
    return NextResponse.json({ error: 'Failed to save correction' }, { status: 500 });
  }
}
