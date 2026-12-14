import { NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { logServerEvent } from '@/lib/server-logger';
import { readJsonBody, validationErrorResponse } from '@/lib/request-validation';
import {
  createAutomationRule,
  createAutomationRuleSchema,
  DuplicateAutomationRuleError,
  findEmailTemplate,
  listAutomationRules,
} from '@/lib/email-templates/store';

export async function GET() {
  const adminUser = await requireCapability('settings:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  try {
    return NextResponse.json({ rules: await listAutomationRules() });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.email_automation_rules.list.error', error });
    return NextResponse.json({ error: 'Failed to fetch automation rules' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const adminUser = await requireCapability('settings:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }

  const body = await readJsonBody(request, createAutomationRuleSchema);
  if (body.kind !== 'valid') return validationErrorResponse(body);

  try {
    const template = await findEmailTemplate(body.data.template_id);
    if (!template) return NextResponse.json({ error: 'Email template not found' }, { status: 404 });

    const rule = await createAutomationRule(adminUser.id, template, body.data);
    return NextResponse.json({ rule }, { status: 201 });
  } catch (error) {
    if (error instanceof DuplicateAutomationRuleError) {
      return NextResponse.json({ error: 'This template already has an automation rule' }, { status: 409 });
    }
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.email_automation_rules.create.error', error });
    return NextResponse.json({ error: 'Failed to create automation rule' }, { status: 500 });
  }
}
