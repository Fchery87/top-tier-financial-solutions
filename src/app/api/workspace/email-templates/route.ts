import { NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { logServerEvent } from '@/lib/server-logger';
import { readJsonBody, validationErrorResponse } from '@/lib/request-validation';
import {
  createEmailTemplate,
  createEmailTemplateSchema,
  listEmailTemplates,
} from '@/lib/email-templates/store';

export async function GET() {
  const adminUser = await requireCapability('settings:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  try {
    return NextResponse.json({ templates: await listEmailTemplates() });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.email_templates.list.error', error });
    return NextResponse.json({ error: 'Failed to fetch email templates' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const adminUser = await requireCapability('settings:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }

  const body = await readJsonBody(request, createEmailTemplateSchema);
  if (body.kind !== 'valid') return validationErrorResponse(body);

  try {
    const template = await createEmailTemplate(adminUser.id, body.data);
    return NextResponse.json({ template }, { status: 201 });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.email_templates.create.error', error });
    return NextResponse.json({ error: 'Failed to create email template' }, { status: 500 });
  }
}
