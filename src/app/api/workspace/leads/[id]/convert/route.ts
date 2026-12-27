import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { can } from '@/lib/capabilities';
import { triggerAutomation } from '@/lib/email-service';
import { logServerEvent } from '@/lib/server-logger';
import { readJsonBody, validationErrorResponse } from '@/lib/request-validation';
import { convertLead } from '@/lib/client-workspace/client-store';
import { serviceTypeField } from '@/lib/client-workspace/client-fields';
import { UnreadableEncryptedInputError } from '@/lib/db-encryption';
import { PLAIN_TEXT_INPUT_ERROR } from '@/lib/request-validation';

const convertSchema = z.object({ service_type: serviceTypeField }).strict();

/**
 * Converts a lead into a client with its first engagement, in one transaction, and marks the lead 'converted'.
 * Needs clients:write and leads:write. A lead that was already converted returns 409 with the existing client id.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const adminUser = await requireCapability('clients:write');
  if (!adminUser || !can(adminUser.role, 'leads:write')) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id } = await params;
  if (!z.uuid().safeParse(id).success) {
    return NextResponse.json({ error: 'Lead not found' }, { status: 404 });
  }

  try {
    const parsed = await readJsonBody(request, convertSchema);
    if (parsed.kind !== 'valid') {
      return validationErrorResponse(parsed);
    }

    const outcome = await convertLead({ leadId: id, serviceType: parsed.data.service_type, now: new Date() });
    if (outcome.result === 'not_found') {
      return NextResponse.json({ error: 'Lead not found' }, { status: 404 });
    }
    if (outcome.result === 'already_converted') {
      return NextResponse.json(
        { error: 'This lead has already been converted to a client', client_id: outcome.clientId },
        { status: 409 },
      );
    }

    try {
      await triggerAutomation('welcome', outcome.clientId, {
        client_name: `${outcome.firstName} ${outcome.lastName}`,
        client_first_name: outcome.firstName,
        client_email: outcome.email,
      });
    } catch (emailError) {
      // The conversion has committed; a failed welcome email is logged, not fatal.
      logServerEvent({ level: 'error', event: 'workspace.leads.convert.welcome_failed', error: emailError });
    }

    return NextResponse.json({
      client_id: outcome.clientId,
      engagement_id: outcome.engagementId,
      lead_id: id,
      lead_status: 'converted',
    }, { status: 201 });
  } catch (error) {
    if (error instanceof UnreadableEncryptedInputError) {
      return NextResponse.json({ error: PLAIN_TEXT_INPUT_ERROR }, { status: 400 });
    }
    logServerEvent({ level: 'error', event: 'workspace.leads.convert.error', error: error });
    return NextResponse.json({ error: 'Failed to convert lead' }, { status: 500 });
  }
}
