'use client';

import * as React from 'react';
import Link from 'next/link';
import { motion } from 'framer-motion';
import { Zap, Loader2, Mail, Bell, CheckCircle2, Clock, AlertTriangle } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { formatTimeAgo } from '@/lib/format';
import type { FollowUpItemKind, FollowUpMissingFact, ManualFollowUpItem } from '@/lib/escalation-follow-up';

interface AutomationFailure {
  id: string;
  to_email: string;
  subject: string;
  trigger_type: string | null;
  error_message: string | null;
  created_at: string | null;
}

interface AutomationStats {
  emailsSentToday: number;
  emailsFailedToday: number;
  pendingEmails: number;
  automationsActive: number;
  disputeEscalations: {
    eligibleNow: number;
    escalatedLast24h: number;
    lastRunAt: string | null;
    lastRunSuccess: boolean | null;
    lastRunDryRun: boolean | null;
    lastRunChecked: number | null;
    lastRunEscalated: number | null;
    lastRunWouldEscalate: number | null;
    lastRunSkipped: number | null;
    lastRunError: string | null;
    health: 'healthy' | 'warning' | 'error' | 'disabled';
    manualFollowUp?: { total: number; items: ManualFollowUpItem[] };
  };
  recentFailures: AutomationFailure[];
}

const ITEM_KIND_WORDS: Record<FollowUpItemKind, string> = {
  personal_info: 'Personal-information disputes',
  inquiry: 'Inquiry disputes',
  secondary_bureau: 'Secondary agency disputes',
  combined: 'Combined letters',
};

const MISSING_FACT_WORDS: Record<FollowUpMissingFact, string> = {
  'passed deadline': 'The bureau\u2019s response deadline has not passed yet.',
  'response deadline': 'No response deadline is recorded. Record the bureau\u2019s response first.',
  'response result': 'The result for this item is not recorded. Record it, or if the letter covered several items, choose this item\u2019s result in the dispute wizard. If a later dispute that may be about this item has a response, check it, and confirm in the wizard if it is about a different item.',
  'frivolous-notice reason': 'The bureau called the dispute frivolous. Enter the reason it gave in the dispute wizard.',
  'new facts': 'It was already verified after a method-of-verification request and there are no new facts to send.',
  'reporting-period end': 'The reporting period is not shown to have ended.',
};

function followUpReason({ reason, item_kind, missing }: ManualFollowUpItem): string {
  switch (reason) {
    case 'letter_identity_incomplete': return 'The client name or address is incomplete, so no letter was drafted.';
    case 'engagement_refused': return 'There is no active service engagement for this dispute.';
    case 'letter_generation_refused': return 'A letter could not be drafted under the dispute rules.';
    case 'bureau_letter_refused': return `No letter was drafted. ${missing ? MISSING_FACT_WORDS[missing] : 'The recorded history does not allow one yet.'}`;
    case 'newer_dispute_result': return 'A newer dispute of this item has a result, so no letter was drafted. Start the follow-up from that dispute.';
    case 'not_disputing': return 'The item is marked not disputing.';
    case 'manual_follow_up': return `${item_kind ? ITEM_KIND_WORDS[item_kind] : 'These disputes'} are not escalated automatically.`;
    case 'company_letter': return 'This letter went to a creditor or collector, so it is never escalated to a bureau. Follow up with the company by hand.';
    case 'account_number_unreadable': return 'The saved account number could not be read, so no letter was drafted. Import the credit report again, or ask an administrator to repair the record.';
    case 'error': return 'Something went wrong. The next run tries again.';
  }
}

export function AutomationStatus() {
  const [stats, setStats] = React.useState<AutomationStats | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [runLoading, setRunLoading] = React.useState<'dry' | 'live' | null>(null);
  const [runMessage, setRunMessage] = React.useState<string | null>(null);
  const [loadFailed, setLoadFailed] = React.useState(false);

  const fetchAutomationStats = React.useCallback(async () => {
    try {
      const response = await fetch('/api/workspace/automation');
      if (response.ok) {
        const data: AutomationStats = await response.json();
        setStats(data);
      }
      setLoadFailed(!response.ok);
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    fetchAutomationStats();
  }, [fetchAutomationStats]);

  const runEscalationAutomation = React.useCallback(async (dryRun: boolean) => {
    setRunLoading(dryRun ? 'dry' : 'live');
    setRunMessage(null);
    try {
      const response = await fetch('/api/workspace/automation/dispute-escalations/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setRunMessage(data?.error || 'Failed to run escalation automation.');
        return;
      }

      const modeLabel = dryRun ? 'Dry run' : 'Live run';
      const counts = `checked ${data.checked ?? 0}, escalated ${data.escalated ?? 0}, would escalate ${data.would_escalate ?? 0}`;
      const manualReasons = ['manual_follow_up', 'company_letter', 'bureau_letter_refused', 'newer_dispute_result', 'account_number_unreadable'];
      const manual = Array.isArray(data.skip_reasons)
        ? data.skip_reasons.filter((entry: { reason?: string }) => manualReasons.includes(entry.reason ?? '')).length
        : 0;
      const followUp = manual > 0 ? ` ${manual} ${manual === 1 ? 'needs' : 'need'} manual follow-up.` : '';
      const errored = Number(data.errored ?? 0);
      if (data.success === false || errored > 0) {
        const failed = errored > 0 ? `: ${errored} ${errored === 1 ? 'dispute' : 'disputes'} could not be escalated` : '';
        setRunMessage(`${modeLabel} failed${failed} (${counts}).${followUp}`);
      } else {
        setRunMessage(`${modeLabel} complete: ${counts}.${followUp}`);
      }
      await fetchAutomationStats();
    } catch {
      setRunMessage('Failed to run escalation automation.');
    } finally {
      setRunLoading(null);
    }
  }, [fetchAutomationStats]);

  if (loading) {
    return (
      <Card className="bg-card border border-border">
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-sm font-semibold">
            <Zap className="h-4 w-4 text-secondary" />
            Automations
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex justify-center py-6">
            <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
          </div>
        </CardContent>
      </Card>
    );
  }

  const automationItems = [
    {
      icon: Mail,
      label: 'Emails sent today',
      value: stats?.emailsSentToday || 0,
      color: 'text-success',
      bgColor: 'bg-success/10',
      status: 'info',
    },
    {
      icon: Bell,
      label: 'Emails queued',
      value: stats?.pendingEmails || 0,
      color: 'text-secondary',
      bgColor: 'bg-secondary/10',
      status: stats?.pendingEmails ? 'pending' : 'info',
    },
    {
      icon: AlertTriangle,
      label: 'Failures (24h)',
      value: stats?.emailsFailedToday || 0,
      color: stats && stats.emailsFailedToday > 0 ? 'text-destructive' : 'text-muted-foreground',
      bgColor: stats && stats.emailsFailedToday > 0 ? 'bg-destructive/10' : 'bg-muted/50',
      status: stats && stats.emailsFailedToday > 0 ? 'issue' : 'info',
    },
  ];

  const disputeEscalations = stats?.disputeEscalations ?? {
    eligibleNow: 0,
    escalatedLast24h: 0,
    lastRunAt: null,
    lastRunSuccess: null,
    lastRunDryRun: null,
    lastRunChecked: null,
    lastRunEscalated: null,
    lastRunWouldEscalate: null,
    lastRunSkipped: null,
    lastRunError: null,
    health: 'warning' as const,
  };
  const escalationHealth = disputeEscalations.health;
  const escalationHealthLabel =
    escalationHealth === 'healthy'
      ? 'Escalation automation healthy'
      : escalationHealth === 'error'
        ? 'Escalation automation failed'
        : escalationHealth === 'disabled'
          ? 'Escalation automation disabled'
          : 'Escalation automation needs attention';
  const escalationHealthColor =
    escalationHealth === 'healthy'
      ? 'text-success'
      : escalationHealth === 'error'
        ? 'text-destructive'
        : escalationHealth === 'disabled'
          ? 'text-muted-foreground'
          : 'text-warning';

  // Without any figures there is nothing truthful to show, so no zeros and no "operational" badge.
  if (loadFailed && !stats) {
    return (
      <Card className="bg-card border border-border">
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-sm font-semibold">
            <Zap aria-hidden="true" className="h-4 w-4 text-secondary" />
            Automations
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p role="alert" className="text-sm text-destructive">Could not load automation status.</p>
          <Button size="sm" variant="outline" onClick={() => void fetchAutomationStats()}>Try again</Button>
        </CardContent>
      </Card>
    );
  }
  const followUp = stats?.disputeEscalations.manualFollowUp;

  return (
    <Card className="bg-card border border-border">
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between">
          <div>
            <CardTitle className="flex items-center gap-2 text-sm font-semibold">
              <Zap className="h-4 w-4 text-secondary" />
              Today&apos;s Automations
            </CardTitle>
            <CardDescription>
              {stats?.automationsActive || 0} active workflows
            </CardDescription>
          </div>
          <div className="flex items-center gap-1 px-2 py-1 rounded-full bg-success/10">
            <span className={`w-2 h-2 rounded-full ${
              stats && stats.emailsFailedToday > 0 ? 'bg-warning/100 animate-pulse' : 'bg-success/100 animate-pulse'
            }`} />
            <span className={`text-xs font-medium ${
              stats && stats.emailsFailedToday > 0 ? 'text-warning' : 'text-success'
            }`}>
              {stats && stats.emailsFailedToday > 0 ? 'Attention needed' : 'Active'}
            </span>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <div className="space-y-3">
          {automationItems.map((item, index) => {
            const Icon = item.icon;
            
            return (
              <motion.div
                key={item.label}
                initial={{ opacity: 0, x: -10 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: index * 0.1 }}
                className="flex items-center gap-3"
              >
                <div className={`p-2 rounded-lg ${item.bgColor}`}>
                  {item.status === 'issue' ? (
                    <AlertTriangle className={`w-4 h-4 ${item.color}`} />
                  ) : item.status === 'pending' ? (
                    <Clock className={`w-4 h-4 ${item.color}`} />
                  ) : (
                    <Icon className={`w-4 h-4 ${item.color}`} />
                  )}
                </div>
                <div className="flex-1">
                  <p className="text-sm">{item.label}</p>
                </div>
                <span className={`text-sm font-semibold ${item.color}`}>
                  {item.value}
                </span>
              </motion.div>
            );
          })}
        </div>

        <div className="mt-4 pt-4 border-t border-border/50 space-y-2">
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={!!runLoading}
              onClick={() => runEscalationAutomation(true)}
            >
              {runLoading === 'dry' ? 'Running Dry-Run...' : 'Run Dry-Run'}
            </Button>
            <Button
              size="sm"
              disabled={!!runLoading}
              onClick={() => runEscalationAutomation(false)}
            >
              {runLoading === 'live' ? 'Running Live...' : 'Run Live'}
            </Button>
          </div>
          {runMessage ? (
            <p className="text-xs text-muted-foreground">{runMessage}</p>
          ) : null}

          <div className="space-y-1">
            <p className={`text-xs font-medium flex items-center gap-1 ${escalationHealthColor}`}>
              {escalationHealth === 'healthy' ? (
                <CheckCircle2 className="w-3 h-3" />
              ) : escalationHealth === 'error' ? (
                <AlertTriangle className="w-3 h-3" />
              ) : (
                <Clock className="w-3 h-3" />
              )}
              {escalationHealthLabel}
            </p>
            <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <span>Escalations eligible now</span>
              <span className="text-right font-medium">{disputeEscalations.eligibleNow || 0}</span>
              <span>Escalated in last 24h</span>
              <span className="text-right font-medium">{disputeEscalations.escalatedLast24h || 0}</span>
              <span>Escalation last run</span>
              <span className="text-right font-medium">
                {disputeEscalations.lastRunAt
                  ? formatTimeAgo(disputeEscalations.lastRunAt)
                  : 'Never'}
              </span>
            </div>
            {disputeEscalations.lastRunDryRun ? (
              <p className="text-xs text-warning">Last run was dry-run mode.</p>
            ) : null}
            {disputeEscalations.lastRunError ? (
              <p className="text-xs text-destructive truncate">
                Last escalation error: {disputeEscalations.lastRunError}
              </p>
            ) : null}
          </div>

          {followUp && (
            <div className="space-y-1">
              <h3 className="text-xs font-medium flex items-center gap-1">
                {followUp.total > 0
                  ? <AlertTriangle aria-hidden="true" className="w-3 h-3 text-warning" />
                  : <CheckCircle2 aria-hidden="true" className="w-3 h-3 text-success" />}
                Needs manual follow-up ({followUp.total})
              </h3>
              {followUp.total === 0 ? (
                <p className="text-xs text-muted-foreground">Nothing from the last live run needs follow-up.</p>
              ) : (
                <ul aria-label="Disputes needing manual follow-up" className="space-y-1">
                  {followUp.items.map((item) => (
                    <li key={item.dispute_id} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/40 px-3 py-2 text-xs">
                      <span className="min-w-0 flex-1">{followUpReason(item)}</span>
                      <Link
                        href={`/workspace/disputes?${new URLSearchParams({ dispute: item.dispute_id }).toString()}`}
                        className="rounded-sm font-medium text-secondary underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        Open dispute {item.dispute_id.slice(0, 8)}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
              {followUp.total > followUp.items.length && (
                <p className="text-xs text-muted-foreground">Showing {followUp.items.length} of {followUp.total}.</p>
              )}
            </div>
          )}

          {stats && stats.recentFailures.length > 0 && (
            <div className="space-y-1">
              <p className="text-xs font-medium text-destructive flex items-center gap-1">
                <AlertTriangle className="w-3 h-3" />
                Recent failures
              </p>
              {stats.recentFailures.map((f) => (
                <div key={f.id} className="flex items-center justify-between text-xs text-muted-foreground">
                  <span className="truncate max-w-[180px]">{f.subject || 'Email send failed'}</span>
                  <span className="whitespace-nowrap ml-2">{formatTimeAgo(f.created_at)}</span>
                </div>
              ))}
            </div>
          )}
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Last check: just now</span>
            <span className="flex items-center gap-1">
              {stats && stats.emailsFailedToday > 0 ? (
                <AlertTriangle className="w-3 h-3 text-warning" />
              ) : (
                <CheckCircle2 className="w-3 h-3 text-success" />
              )}
              {stats && stats.emailsFailedToday > 0
                ? 'Some automations are failing'
                : 'All systems operational'}
            </span>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
