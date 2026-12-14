import 'server-only';

import { randomUUID } from 'crypto';
import { asc, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db/client';
import { emailAutomationRules, emailTemplates, emailTriggerTypeEnum } from '@/db/schema';
import { recordAdminActivity } from '@/lib/admin-activity';

type EmailTemplateRow = typeof emailTemplates.$inferSelect;

const variableName = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_]+$/, 'variable names are letters, digits, underscores');

/** Create body for POST /api/workspace/email-templates. */
export const createEmailTemplateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  trigger_type: z.enum(emailTriggerTypeEnum.enumValues),
  subject: z.string().trim().min(1).max(300),
  html_content: z.string().min(1).max(100_000),
  text_content: z.string().max(100_000).nullish(),
  variables: z.array(variableName).max(50).optional(),
  is_active: z.boolean().optional(),
}).strict();

/** Partial update body for PATCH /api/workspace/email-templates/[id]. */
export const updateEmailTemplateSchema = createEmailTemplateSchema.partial().strict();

/** Create body for POST /api/workspace/email-automation-rules; the trigger is the template's own. */
export const createAutomationRuleSchema = z.object({
  template_id: z.string().trim().min(1).max(100),
  delay_minutes: z.number().int().min(0).max(60 * 24 * 30).optional(),
}).strict();

/** PATCH body for /api/workspace/email-automation-rules/[id]: toggle and/or retime a rule. */
export const updateAutomationRuleSchema = z.object({
  is_active: z.boolean().optional(),
  delay_minutes: z.number().int().min(0).max(60 * 24 * 30).optional(),
}).strict().refine((body) => body.is_active !== undefined || body.delay_minutes !== undefined, {
  message: 'Nothing to update',
});

function parseVariables(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function serializeEmailTemplate(row: EmailTemplateRow) {
  return {
    id: row.id,
    name: row.name,
    trigger_type: row.triggerType,
    subject: row.subject,
    html_content: row.htmlContent,
    text_content: row.textContent,
    variables: parseVariables(row.variables),
    is_active: row.isActive ?? false,
    created_at: row.createdAt?.toISOString() ?? null,
    updated_at: row.updatedAt?.toISOString() ?? null,
  };
}

export async function listEmailTemplates() {
  const rows = await db.select().from(emailTemplates).orderBy(desc(emailTemplates.createdAt));
  return rows.map(serializeEmailTemplate);
}

export async function findEmailTemplate(id: string): Promise<EmailTemplateRow | null> {
  const [row] = await db.select().from(emailTemplates).where(eq(emailTemplates.id, id)).limit(1);
  return row ?? null;
}

/** Thrown when a template already has an automation rule; the route maps it to 409. */
export class DuplicateAutomationRuleError extends Error {
  constructor() {
    super('This template already has an automation rule');
    this.name = 'DuplicateAutomationRuleError';
  }
}

export async function createEmailTemplate(
  actorUserId: string,
  input: z.infer<typeof createEmailTemplateSchema>,
) {
  const id = randomUUID();
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx.insert(emailTemplates).values({
      id,
      name: input.name,
      triggerType: input.trigger_type,
      subject: input.subject,
      htmlContent: input.html_content,
      textContent: input.text_content ?? null,
      variables: JSON.stringify(input.variables ?? []),
      isActive: input.is_active ?? true,
      createdAt: now,
      updatedAt: now,
    });
    await recordAdminActivity(tx, {
      actorUserId,
      action: 'email_template.created',
      subjectType: 'automation',
      subjectId: id,
      metadata: { triggerType: input.trigger_type },
    });
  });
  const created = await findEmailTemplate(id);
  return created ? serializeEmailTemplate(created) : null;
}

export async function updateEmailTemplate(
  actorUserId: string,
  id: string,
  input: z.infer<typeof updateEmailTemplateSchema>,
) {
  const changes: Partial<typeof emailTemplates.$inferInsert> = {};
  if (input.name !== undefined) changes.name = input.name;
  if (input.trigger_type !== undefined) changes.triggerType = input.trigger_type;
  if (input.subject !== undefined) changes.subject = input.subject;
  if (input.html_content !== undefined) changes.htmlContent = input.html_content;
  if (input.text_content !== undefined) changes.textContent = input.text_content ?? null;
  if (input.variables !== undefined) changes.variables = JSON.stringify(input.variables);
  if (input.is_active !== undefined) changes.isActive = input.is_active;

  await db.transaction(async (tx) => {
    await tx
      .update(emailTemplates)
      .set({ ...changes, updatedAt: new Date() })
      .where(eq(emailTemplates.id, id));
    // Rules are matched by their own trigger when mail is sent, so they must follow the template's trigger.
    if (input.trigger_type !== undefined) {
      await tx
        .update(emailAutomationRules)
        .set({ triggerType: input.trigger_type, updatedAt: new Date() })
        .where(eq(emailAutomationRules.templateId, id));
    }
    await recordAdminActivity(tx, {
      actorUserId,
      action: 'email_template.updated',
      subjectType: 'automation',
      subjectId: id,
      metadata: { changedFields: Object.keys(input).sort() },
    });
  });
  const updated = await findEmailTemplate(id);
  return updated ? serializeEmailTemplate(updated) : null;
}

export async function listAutomationRules() {
  const rows = await db
    .select({
      id: emailAutomationRules.id,
      templateId: emailAutomationRules.templateId,
      templateName: emailTemplates.name,
      triggerType: emailAutomationRules.triggerType,
      delayMinutes: emailAutomationRules.delayMinutes,
      isActive: emailAutomationRules.isActive,
    })
    .from(emailAutomationRules)
    .innerJoin(emailTemplates, eq(emailAutomationRules.templateId, emailTemplates.id))
    .orderBy(asc(emailAutomationRules.triggerType));
  return rows.map((row) => ({
    id: row.id,
    template_id: row.templateId,
    template_name: row.templateName,
    trigger_type: row.triggerType,
    delay_minutes: row.delayMinutes ?? 0,
    is_active: row.isActive ?? false,
  }));
}

export async function createAutomationRule(
  actorUserId: string,
  template: EmailTemplateRow,
  input: z.infer<typeof createAutomationRuleSchema>,
) {
  const id = randomUUID();
  const now = new Date();
  const values = {
    id,
    templateId: template.id,
    triggerType: template.triggerType,
    delayMinutes: input.delay_minutes ?? 0,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };
  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: emailAutomationRules.id })
      .from(emailAutomationRules)
      .where(eq(emailAutomationRules.templateId, template.id))
      .limit(1);
    if (existing) throw new DuplicateAutomationRuleError();
    await tx.insert(emailAutomationRules).values(values);
    await recordAdminActivity(tx, {
      actorUserId,
      action: 'email_automation_rule.created',
      subjectType: 'automation',
      subjectId: id,
      metadata: { templateId: template.id, triggerType: template.triggerType },
    });
  });
  return {
    id,
    template_id: template.id,
    template_name: template.name,
    trigger_type: template.triggerType,
    delay_minutes: values.delayMinutes,
    is_active: true,
  };
}

export async function findAutomationRule(id: string) {
  const [row] = await db
    .select({ id: emailAutomationRules.id, isActive: emailAutomationRules.isActive })
    .from(emailAutomationRules)
    .where(eq(emailAutomationRules.id, id))
    .limit(1);
  return row ?? null;
}

export async function updateAutomationRule(
  actorUserId: string,
  id: string,
  input: z.infer<typeof updateAutomationRuleSchema>,
) {
  const changes: Partial<typeof emailAutomationRules.$inferInsert> = {};
  if (input.is_active !== undefined) changes.isActive = input.is_active;
  if (input.delay_minutes !== undefined) changes.delayMinutes = input.delay_minutes;

  await db.transaction(async (tx) => {
    await tx
      .update(emailAutomationRules)
      .set({ ...changes, updatedAt: new Date() })
      .where(eq(emailAutomationRules.id, id));
    await recordAdminActivity(tx, {
      actorUserId,
      action: 'email_automation_rule.updated',
      subjectType: 'automation',
      subjectId: id,
      metadata: { changedFields: Object.keys(input).sort(), isActive: input.is_active ?? null },
    });
  });
  return { id, ...input };
}
