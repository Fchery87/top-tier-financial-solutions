import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { triggerAutomation } from '@/lib/email-service';
import { rateLimited } from '@/lib/rate-limit-middleware';
import { sensitiveLimiter } from '@/lib/rate-limit';
import { logServerEvent } from '@/lib/server-logger';
import { noEncryptedInput, readJsonBody, validationErrorResponse } from '@/lib/request-validation';
import { parsePagination } from '@/lib/pagination';
import { createClient, listClients, type ClientSortBy } from '@/lib/client-workspace/client-store';
import { optionalText, optionalDate, ssnLast4Field, serviceTypeField } from '@/lib/client-workspace/client-fields';
import { UnreadableEncryptedInputError } from '@/lib/db-encryption';

const clientCreateSchema = z.object({
  first_name: noEncryptedInput(z.string().trim().min(1).max(200)),
  last_name: noEncryptedInput(z.string().trim().min(1).max(200)),
  email: z.string().trim().max(320).pipe(z.email()),
  phone: optionalText(50),
  notes: optionalText(5_000),
  user_id: optionalText(128),
  street_address: optionalText(300),
  city: optionalText(100),
  state: optionalText(100),
  zip_code: optionalText(20),
  date_of_birth: optionalDate,
  ssn_last_4: ssnLast4Field,
  // When present, the client's first engagement is opened (at Lead) in the same transaction.
  service_type: serviceTypeField.optional(),
}).strict();

const SORTS: readonly ClientSortBy[] = ['name', 'email', 'status', 'converted_at', 'created_at'];

async function getHandler(request: NextRequest) {
  const adminUser = await requireCapability('clients:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const searchParams = request.nextUrl.searchParams;
  const { page, limit, offset } = parsePagination(searchParams, { defaultLimit: 10 });
  const search = (searchParams.get('search') || '').slice(0, 200);
  const status = searchParams.get('status');
  const sortParam = searchParams.get('sort_by') as ClientSortBy | null;
  const archived = searchParams.get('archived');

  try {
    // Matching and name ordering run on decrypted values inside the store; ciphertext never reaches the browser.
    const { items, total, searchTruncated } = await listClients({
      search,
      status: status && status !== 'all' ? status : null,
      includeArchived: searchParams.get('include_archived') === 'true' || archived === 'only',
      archivedOnly: archived === 'only',
      sortBy: sortParam && SORTS.includes(sortParam) ? sortParam : 'created_at',
      // Names read A to Z unless the caller asks for descending; every other sort defaults to newest or largest first.
      sortOrder: searchParams.get('sort_order') === 'desc' ? 'desc'
        : searchParams.get('sort_order') === 'asc' ? 'asc'
        : sortParam === 'name' ? 'asc' : 'desc',
      limit,
      offset,
    });

    return NextResponse.json({
      items: items.map((c) => ({
        id: c.id,
        user_id: c.userId,
        lead_id: c.leadId,
        first_name: c.firstName,
        last_name: c.lastName,
        email: c.email,
        phone: c.phone,
        street_address: c.streetAddress,
        city: c.city,
        state: c.state,
        zip_code: c.zipCode,
        status: c.status,
        notes: c.notes,
        notes_unreadable: c.notesUnreadable ?? false,
        archived_at: c.archivedAt?.toISOString() ?? null,
        converted_at: c.convertedAt?.toISOString(),
        created_at: c.createdAt?.toISOString(),
        updated_at: c.updatedAt?.toISOString(),
        user_name: c.userName,
      })),
      total,
      page,
      limit,
      search_truncated: searchTruncated,
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.clients.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch clients' }, { status: 500 });
  }
}

async function postHandler(request: NextRequest) {
  const adminUser = await requireCapability('clients:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  try {
    const parsed = await readJsonBody(request, clientCreateSchema);
    if (parsed.kind !== 'valid') {
      return validationErrorResponse(parsed);
    }
    const body = parsed.data;
    const now = new Date();

    const { clientId, engagementId } = await createClient({
      firstName: body.first_name,
      lastName: body.last_name,
      email: body.email,
      phone: body.phone ?? null,
      streetAddress: body.street_address ?? null,
      city: body.city ?? null,
      state: body.state ?? null,
      zipCode: body.zip_code ?? null,
      dateOfBirth: body.date_of_birth ?? null,
      ssnLast4: body.ssn_last_4 ?? null,
      notes: body.notes ?? null,
      userId: body.user_id ?? null,
      serviceType: body.service_type ?? null,
      now,
    });

    // Send welcome email to new client
    try {
      await triggerAutomation('welcome', clientId, {
        client_name: `${body.first_name} ${body.last_name}`,
        client_first_name: body.first_name,
        client_email: body.email,
      });
    } catch (emailError) {
      // Log but don't fail the request
      logServerEvent({ level: 'error', event: 'server.app.api.admin.clients.error', error: emailError });
    }

    return NextResponse.json({
      id: clientId,
      engagement_id: engagementId,
      first_name: body.first_name,
      last_name: body.last_name,
      email: body.email,
      phone: body.phone ?? null,
      status: 'active',
      notes: body.notes ?? null,
      user_id: body.user_id ?? null,
      converted_at: now.toISOString(),
      created_at: now.toISOString(),
    }, { status: 201 });
  } catch (error) {
    if (error instanceof UnreadableEncryptedInputError) {
      return NextResponse.json({ error: 'Invalid client details' }, { status: 400 });
    }
    logServerEvent({ level: 'error', event: 'server.app.api.admin.clients.error', error: error });
    return NextResponse.json({ error: 'Failed to create client' }, { status: 500 });
  }
}

// Export rate-limited handlers
export const GET = rateLimited(sensitiveLimiter)(getHandler);
export const POST = rateLimited(sensitiveLimiter)(postHandler);
