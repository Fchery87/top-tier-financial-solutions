import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { readJsonBody, validationErrorResponse } from '@/lib/request-validation';
import { creditorAddressSchema } from '@/lib/non-bureau-dispute';
import { DuplicateCreditorAddressError, updateCreditorAddress } from '@/lib/creditor-address-store';
import { logServerEvent } from '@/lib/server-logger';
import { db } from '@/db/client';
import { creditorAddresses } from '@/db/schema';
import { eq } from 'drizzle-orm';

export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireCapability('settings:write');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const parsed = await readJsonBody(request, creditorAddressSchema);
  if (parsed.kind !== 'valid') return validationErrorResponse(parsed);
  try {
    const row = await updateCreditorAddress((await params).id, parsed.data);
    return row
      ? NextResponse.json({ address: row })
      : NextResponse.json({ error: 'Creditor address not found' }, { status: 404 });
  } catch (error) {
    if (error instanceof DuplicateCreditorAddressError) {
      return NextResponse.json({ error: 'An address for this name and entity type already exists', code: error.code }, { status: 409 });
    }
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.creditor_addresses.error', error });
    return NextResponse.json({ error: 'Failed to update creditor address' }, { status: 500 });
  }
}

export async function DELETE(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireCapability('settings:write');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  try {
    const deleted = await db
      .delete(creditorAddresses)
      .where(eq(creditorAddresses.id, (await params).id))
      .returning({ id: creditorAddresses.id });
    return deleted.length > 0
      ? NextResponse.json({ success: true })
      : NextResponse.json({ error: 'Creditor address not found' }, { status: 404 });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.creditor_addresses.error', error });
    return NextResponse.json({ error: 'Failed to delete creditor address' }, { status: 500 });
  }
}
