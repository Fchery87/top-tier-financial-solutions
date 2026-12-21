import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { readJsonBody, validationErrorResponse } from '@/lib/request-validation';
import { creditorAddressSchema } from '@/lib/non-bureau-dispute';
import { createCreditorAddress, DuplicateCreditorAddressError, listCreditorAddresses } from '@/lib/creditor-address-store';
import { logServerEvent } from '@/lib/server-logger';
import { db } from '@/db/client';
import { recordAdminActivity } from '@/lib/admin-activity';

export async function GET(request: NextRequest) {
  const user = await requireCapability('settings:read');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  try {
    const addresses = await listCreditorAddresses(request.nextUrl.searchParams.get('search') || undefined);
    await recordAdminActivity(db, {
      actorUserId: user.id,
      action: 'creditor_addresses.read',
      subjectType: 'settings',
      subjectId: 'creditor_addresses',
      metadata: {
        route: request.nextUrl.pathname,
        requestId: request.headers.get('x-request-id') ?? 'unavailable',
      },
    });
    return NextResponse.json({ addresses });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.creditor_addresses.error', error });
    return NextResponse.json({ error: 'Failed to load creditor addresses' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const user = await requireCapability('settings:write');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const parsed = await readJsonBody(request, creditorAddressSchema);
  if (parsed.kind !== 'valid') return validationErrorResponse(parsed);
  try {
    return NextResponse.json({ address: await createCreditorAddress(parsed.data) }, { status: 201 });
  } catch (error) {
    if (error instanceof DuplicateCreditorAddressError) {
      return NextResponse.json({ error: 'An address for this name and entity type already exists', code: error.code }, { status: 409 });
    }
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.creditor_addresses.error', error });
    return NextResponse.json({ error: 'Failed to create creditor address' }, { status: 500 });
  }
}
