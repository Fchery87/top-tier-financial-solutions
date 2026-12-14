'use client';

import * as React from 'react';
import { CheckCircle2, Eye, Loader2, Mail, Pencil, Plus, Zap } from 'lucide-react';
import { toast } from 'sonner';
import type { emailTriggerTypeEnum } from '@/db/schema';
import { AdminPageHeader } from '@/components/workspace/AdminPageHeader';
import { StatGrid } from '@/components/workspace/StatGrid';
import { Card, CardContent } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Textarea } from '@/components/ui/Textarea';

type TriggerType = (typeof emailTriggerTypeEnum.enumValues)[number];

/** Every trigger the email_trigger_type enum allows (kept in step with db/schema.ts). */
const TRIGGER_TYPES: TriggerType[] = [
  'welcome',
  'message_received',
  'dispute_created',
  'dispute_sent',
  'response_received',
  'item_deleted',
  'progress_report',
  'agreement_sent',
  'agreement_signed',
  'payment_received',
  'invoice_issued',
  'document_rejected',
  'request_reminder',
  'bank_authorization_received',
  'payment_settled',
  'payment_returned',
  'bank_authorization_revoked',
  'custom',
];

/** Operational notices the firm relies on; each gets a row even before a rule exists. */
const OPERATIONAL_TRIGGERS: TriggerType[] = [
  'document_rejected',
  'request_reminder',
  'invoice_issued',
  'payment_received',
  'payment_settled',
  'payment_returned',
  'bank_authorization_received',
  'bank_authorization_revoked',
];

interface EmailTemplate {
  id: string;
  name: string;
  trigger_type: TriggerType;
  subject: string;
  html_content: string;
  text_content: string | null;
  variables: string[];
  is_active: boolean;
}

interface AutomationRule {
  id: string;
  template_id: string;
  template_name: string;
  trigger_type: TriggerType;
  delay_minutes: number;
  is_active: boolean;
}

interface Draft {
  name: string;
  trigger_type: TriggerType;
  subject: string;
  html_content: string;
  text_content: string;
  variables: string;
  is_active: boolean;
}

const EMPTY_DRAFT: Draft = {
  name: '',
  trigger_type: 'custom',
  subject: '',
  html_content: '',
  text_content: '',
  variables: '',
  is_active: true,
};

export function formatTrigger(type: string): string {
  return type.split('_').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

function toDraft(template: EmailTemplate): Draft {
  return {
    name: template.name,
    trigger_type: template.trigger_type,
    subject: template.subject,
    html_content: template.html_content,
    text_content: template.text_content ?? '',
    variables: template.variables.join(', '),
    is_active: template.is_active,
  };
}

function toPayload(draft: Draft) {
  return {
    name: draft.name.trim(),
    trigger_type: draft.trigger_type,
    subject: draft.subject.trim(),
    html_content: draft.html_content,
    text_content: draft.text_content.trim() ? draft.text_content : null,
    variables: draft.variables.split(',').map((v) => v.trim()).filter(Boolean),
    is_active: draft.is_active,
  };
}

async function readError(response: Response, fallback: string): Promise<string> {
  const data = await response.json().catch(() => null) as { error?: string } | null;
  return data?.error ?? fallback;
}

export function EmailTemplatesManager() {
  const [templates, setTemplates] = React.useState<EmailTemplate[]>([]);
  const [rules, setRules] = React.useState<AutomationRule[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [editing, setEditing] = React.useState<{ id: string | null; draft: Draft } | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [preview, setPreview] = React.useState<EmailTemplate | null>(null);
  const [pendingRule, setPendingRule] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    try {
      const [templatesResponse, rulesResponse] = await Promise.all([
        fetch('/api/workspace/email-templates'),
        fetch('/api/workspace/email-automation-rules'),
      ]);
      if (templatesResponse.ok) setTemplates(((await templatesResponse.json()) as { templates?: EmailTemplate[] }).templates ?? []);
      else toast.error(await readError(templatesResponse, 'Could not load email templates'));
      if (rulesResponse.ok) setRules(((await rulesResponse.json()) as { rules?: AutomationRule[] }).rules ?? []);
      else toast.error(await readError(rulesResponse, 'Could not load automation rules'));
    } catch {
      toast.error('Could not load email templates');
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const updateDraft = (patch: Partial<Draft>) => {
    setEditing((current) => (current ? { ...current, draft: { ...current.draft, ...patch } } : current));
  };

  const saveTemplate = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editing) return;
    setSaving(true);
    try {
      const isNew = editing.id === null;
      const response = await fetch(
        isNew ? '/api/workspace/email-templates' : `/api/workspace/email-templates/${editing.id}`,
        {
          method: isNew ? 'POST' : 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(toPayload(editing.draft)),
        },
      );
      if (!response.ok) {
        toast.error(await readError(response, 'Could not save the template'));
        return;
      }
      toast.success(isNew ? 'Template created' : 'Template updated');
      setEditing(null);
      await load();
    } catch {
      toast.error('Could not save the template');
    } finally {
      setSaving(false);
    }
  };

  const setRuleActive = async (rule: AutomationRule, isActive: boolean) => {
    setPendingRule(rule.id);
    try {
      const response = await fetch(`/api/workspace/email-automation-rules/${rule.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_active: isActive }),
      });
      if (!response.ok) {
        toast.error(await readError(response, 'Could not update the rule'));
        return;
      }
      setRules((current) => current.map((r) => (r.id === rule.id ? { ...r, is_active: isActive } : r)));
    } catch {
      toast.error('Could not update the rule');
    } finally {
      setPendingRule(null);
    }
  };

  const addRule = async (template: EmailTemplate) => {
    setPendingRule(template.id);
    try {
      const response = await fetch('/api/workspace/email-automation-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ template_id: template.id }),
      });
      if (!response.ok) {
        toast.error(await readError(response, 'Could not create the rule'));
        return;
      }
      toast.success('Automation rule created');
      await load();
    } catch {
      toast.error('Could not create the rule');
    } finally {
      setPendingRule(null);
    }
  };

  if (loading) {
    return (
      <div className="flex min-h-[40vh] items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-secondary" aria-label="Loading email templates" />
      </div>
    );
  }

  const otherRules = rules.filter((rule) => !OPERATIONAL_TRIGGERS.includes(rule.trigger_type));

  return (
    <div className="space-y-6">
      <AdminPageHeader
        eyebrow="Settings"
        title="Email Templates"
        description="Templates for automated client notices, and the rules that decide when they send."
        actions={
          <Button variant="outline" size="sm" onClick={() => setEditing({ id: null, draft: EMPTY_DRAFT })}>
            <Plus className="mr-2 h-4 w-4" />
            Create Template
          </Button>
        }
      />

      <StatGrid
        items={[
          { label: 'Templates', value: templates.length, icon: Mail, tone: 'brass' },
          { label: 'Active templates', value: templates.filter((t) => t.is_active).length, icon: CheckCircle2, tone: 'up' },
          { label: 'Active rules', value: rules.filter((r) => r.is_active).length, icon: Zap },
        ]}
        columns={3}
      />

      <section aria-labelledby="automation-rules-heading" className="space-y-3">
        <h2 id="automation-rules-heading" className="text-lg font-semibold tracking-tight">Automation rules</h2>
        <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          {OPERATIONAL_TRIGGERS.map((trigger) => {
            const triggerRules = rules.filter((rule) => rule.trigger_type === trigger);
            const template = templates.find((t) => t.trigger_type === trigger);
            return (
              <div key={trigger} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div>
                  <p className="text-sm font-medium text-foreground">{formatTrigger(trigger)}</p>
                  <p className="text-xs text-muted-foreground">
                    {triggerRules.length > 0
                      ? triggerRules.map((rule) => rule.template_name).join(', ')
                      : template ? 'No rule yet' : 'No template for this trigger yet'}
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  {triggerRules.map((rule) => (
                    <RuleSwitch key={rule.id} rule={rule} disabled={pendingRule === rule.id} onChange={setRuleActive} />
                  ))}
                  {triggerRules.length === 0 && template && (
                    <Button variant="outline" size="sm" disabled={pendingRule === template.id} onClick={() => void addRule(template)}>
                      Add rule
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
          {otherRules.map((rule) => (
            <div key={rule.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div>
                <p className="text-sm font-medium text-foreground">{formatTrigger(rule.trigger_type)}</p>
                <p className="text-xs text-muted-foreground">{rule.template_name}</p>
              </div>
              <RuleSwitch rule={rule} disabled={pendingRule === rule.id} onChange={setRuleActive} />
            </div>
          ))}
        </div>
      </section>

      <section aria-labelledby="templates-heading" className="space-y-3">
        <h2 id="templates-heading" className="text-lg font-semibold tracking-tight">Templates</h2>
        {templates.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
            No templates yet. Create one to start sending automated notices.
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border bg-border md:grid-cols-2 lg:grid-cols-3">
            {templates.map((template) => (
              <Card key={template.id} className="h-full rounded-none border-0 bg-card shadow-none">
                <CardContent className="space-y-3 pt-6">
                  <div className="flex items-start justify-between gap-2">
                    <h3 className="line-clamp-1 text-base font-semibold tracking-tight text-foreground">{template.name}</h3>
                    <span className="shrink-0 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs">
                      {template.is_active ? 'Active' : 'Inactive'}
                    </span>
                  </div>
                  <p className="line-clamp-2 text-sm text-muted-foreground">{template.subject}</p>
                  <code className="inline-block rounded border border-border bg-muted/50 px-2 py-1 font-mono text-xs text-muted-foreground">
                    {template.trigger_type}
                  </code>
                  <div className="flex gap-2 pt-2">
                    <Button variant="outline" size="sm" aria-label={`Preview ${template.name}`} onClick={() => setPreview(template)}>
                      <Eye className="mr-1.5 h-4 w-4" />Preview
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={`Edit ${template.name}`}
                      onClick={() => setEditing({ id: template.id, draft: toDraft(template) })}
                    >
                      <Pencil className="mr-1.5 h-4 w-4" />Edit Template
                    </Button>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </section>

      <Dialog
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={editing?.id ? 'Edit Template' : 'Create Template'}
        size="lg"
      >
        {editing && (
          <form onSubmit={saveTemplate} className="space-y-4">
            <Field label="Name" htmlFor="email-template-name">
              <Input id="email-template-name" required value={editing.draft.name} onChange={(e) => updateDraft({ name: e.target.value })} />
            </Field>
            <Field label="Trigger" htmlFor="email-template-trigger">
              <Select
                id="email-template-trigger"
                value={editing.draft.trigger_type}
                onChange={(e) => updateDraft({ trigger_type: e.target.value as TriggerType })}
                options={TRIGGER_TYPES.map((type) => ({ value: type, label: formatTrigger(type) }))}
              />
            </Field>
            <Field label="Subject" htmlFor="email-template-subject">
              <Input id="email-template-subject" required value={editing.draft.subject} onChange={(e) => updateDraft({ subject: e.target.value })} />
            </Field>
            <Field label="HTML content" htmlFor="email-template-html">
              <Textarea id="email-template-html" required rows={8} className="font-mono text-xs" value={editing.draft.html_content} onChange={(e) => updateDraft({ html_content: e.target.value })} />
            </Field>
            <Field label="Plain text content" htmlFor="email-template-text">
              <Textarea id="email-template-text" rows={4} className="font-mono text-xs" value={editing.draft.text_content} onChange={(e) => updateDraft({ text_content: e.target.value })} />
            </Field>
            <Field label="Variables (comma separated)" htmlFor="email-template-variables">
              <Input id="email-template-variables" placeholder="client_first_name, company_name" value={editing.draft.variables} onChange={(e) => updateDraft({ variables: e.target.value })} />
            </Field>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={editing.draft.is_active} onChange={(e) => updateDraft({ is_active: e.target.checked })} />
              Active
            </label>
            <div className="flex justify-end gap-2 border-t border-border pt-4">
              <Button type="button" variant="outline" size="sm" onClick={() => setEditing(null)}>Cancel</Button>
              <Button type="submit" size="sm" disabled={saving}>
                {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Save Template
              </Button>
            </div>
          </form>
        )}
      </Dialog>

      <Dialog open={preview !== null} onClose={() => setPreview(null)} title={preview?.name ?? 'Preview'} description={preview?.subject} size="lg">
        {preview && (
          <div className="space-y-4">
            {preview.variables.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {preview.variables.map((variable) => (
                  <code key={variable} className="rounded border border-border bg-muted/50 px-2 py-1 font-mono text-xs">{`{{${variable}}}`}</code>
                ))}
              </div>
            )}
            {/* sandbox with no allowances: template HTML is staff-authored but never runs scripts here. */}
            <iframe sandbox="" srcDoc={preview.html_content} className="h-96 w-full rounded border border-border bg-white" title="Email preview" />
          </div>
        )}
      </Dialog>
    </div>
  );
}

function Field({ label, htmlFor, children }: { label: string; htmlFor: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={htmlFor} className="text-sm font-medium text-foreground">{label}</label>
      {children}
    </div>
  );
}

function RuleSwitch({
  rule,
  disabled,
  onChange,
}: {
  rule: AutomationRule;
  disabled: boolean;
  onChange: (rule: AutomationRule, isActive: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={rule.is_active}
      aria-label={`${rule.template_name} automation`}
      disabled={disabled}
      onClick={() => onChange(rule, !rule.is_active)}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${rule.is_active ? 'bg-secondary' : 'bg-muted'}`}
    >
      <span className={`inline-block h-5 w-5 rounded-full bg-background shadow transition-transform ${rule.is_active ? 'translate-x-5' : 'translate-x-0.5'}`} />
    </button>
  );
}
