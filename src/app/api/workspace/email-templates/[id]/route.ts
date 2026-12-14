import { NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { logServerEvent } from '@/lib/server-logger';
import { readJsonBody, validationErrorResponse } from '@/lib/request-validation';
import {
  findEmailTemplate,
  updateEmailTemplate,
  updateEmailTemplateSchema,
} from '@/lib/email-templates/store';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function PATCH(request: Request, context: RouteContext) {
  const adminUser = await requireCapability('settings:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }

  const body = await readJsonBody(request, updateEmailTemplateSchema);
  if (body.kind !== 'valid') return validationErrorResponse(body);

  const { id } = await context.params;
  try {
    const existing = await findEmailTemplate(id);
    if (!existing) return NextResponse.json({ error: 'Email template not found' }, { status: 404 });

    const template = await updateEmailTemplate(adminUser.id, id, body.data);
    return NextResponse.json({ template });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.email_templates.update.error', error });
    return NextResponse.json({ error: 'Failed to update email template' }, { status: 500 });
  }
}
