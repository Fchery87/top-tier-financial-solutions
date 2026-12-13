import { NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { logServerEvent } from '@/lib/server-logger';
import { readJsonBody, validationErrorResponse } from '@/lib/request-validation';
import {
  findAutomationRule,
  updateAutomationRule,
  updateAutomationRuleSchema,
} from '@/lib/email-templates/store';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function PATCH(request: Request, context: RouteContext) {
  const adminUser = await requireCapability('settings:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }

  const body = await readJsonBody(request, updateAutomationRuleSchema);
  if (body.kind !== 'valid') return validationErrorResponse(body);

  const { id } = await context.params;
  try {
    const existing = await findAutomationRule(id);
    if (!existing) return NextResponse.json({ error: 'Automation rule not found' }, { status: 404 });

    const rule = await updateAutomationRule(adminUser.id, id, body.data);
    return NextResponse.json({ rule });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.email_automation_rules.update.error', error });
    return NextResponse.json({ error: 'Failed to update automation rule' }, { status: 500 });
  }
}
