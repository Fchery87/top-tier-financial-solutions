'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { EmptyState } from '@/components/ui/EmptyState';
import { CheckCircle, Circle, ClipboardList, Clock, FileSignature, MessageSquare, TrendingUp, Briefcase } from 'lucide-react';
import PortalDisputes from '@/components/portal/PortalDisputes';
import PortalScoreHistory from '@/components/portal/PortalScoreHistory';
import PortalTasks from '@/components/portal/PortalTasks';
import PortalDocuments from '@/components/portal/PortalDocuments';
import PortalUploadModal from '@/components/portal/PortalUploadModal';
import PortalLetterApprovals from '@/components/portal/PortalLetterApprovals';
import PortalHighRiskConfirmations from '@/components/portal/PortalHighRiskConfirmations';
import type { PortalOverview as Overview } from '@/lib/portal/overview';

type Loaded = Extract<Overview, { has_client: true }>;

const SERVICE_LABELS: Record<string, string> = {
  credit_restoration: 'Credit restoration',
  credit_audit: 'Credit audit',
};

const humanize = (value: string) => {
  const text = value.replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
};
const formatDate = (value: string) => new Date(value).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });

function EngagementCard({ overview }: { overview: Loaded }) {
  const { engagement, agreement, unread_threads: unread } = overview;
  const cancelledByClient = engagement?.closure_reason === 'cancelled_by_client';

  return (
    <Card className="bg-card/80 backdrop-blur-sm border-border/50">
      <CardHeader>
        <CardTitle className="font-display text-xl flex items-center gap-2">
          <Briefcase className="h-5 w-5 text-secondary" aria-hidden="true" />
          Your engagement
        </CardTitle>
        {engagement && <CardDescription>Opened {formatDate(engagement.opened_at)}</CardDescription>}
      </CardHeader>
      <CardContent className="space-y-4">
        {!engagement ? (
          <p className="text-sm text-muted-foreground">
            We are preparing your engagement. Your next steps appear here as soon as our team sets it up.
          </p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-base font-medium text-foreground">{SERVICE_LABELS[engagement.service_type] ?? humanize(engagement.service_type)}</span>
            <Badge variant={engagement.status === 'active' ? 'info' : 'default'}>{humanize(engagement.lifecycle_stage)}</Badge>
          </div>
        )}

        {cancelledByClient && (
          <p className="border-l-2 border-secondary/60 pl-3 text-sm text-muted-foreground">
            You cancelled your service agreement{engagement?.closed_at ? ` on ${formatDate(engagement.closed_at)}` : ''}. Your engagement is closed and no fees will be charged.
          </p>
        )}

        {agreement?.status === 'pending' && (
          <Link href="/portal/agreement" className="flex items-center gap-2 text-sm font-medium text-secondary underline-offset-4 hover:underline">
            <FileSignature className="h-4 w-4" aria-hidden="true" />
            Review and sign your service agreement
          </Link>
        )}
        {agreement?.cancellation_window === 'open' && agreement.cancellation_deadline && (
          <Link href="/portal/agreement" className="flex items-start gap-2 text-sm text-muted-foreground underline-offset-4 hover:underline">
            <Clock className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
            You can cancel your agreement without charge until {formatDate(agreement.cancellation_deadline)}.
          </Link>
        )}
        {unread > 0 && (
          <Link href="/portal/messages" className="flex items-center gap-2 text-sm font-medium text-secondary underline-offset-4 hover:underline">
            <MessageSquare className="h-4 w-4" aria-hidden="true" />
            {unread} unread message{unread === 1 ? '' : 's'} from our team
          </Link>
        )}
      </CardContent>
    </Card>
  );
}

function OnboardingCard({ onboarding }: { onboarding: Loaded['onboarding'] }) {
  if (!onboarding.engagement_id) return null;
  const checklist = onboarding.document_checklist ?? [];
  const accepted = checklist.filter((item) => item.completed).length;
  return (
    <Card className="bg-card/80 backdrop-blur-sm border-border/50">
      <CardHeader>
        <CardTitle className="font-display text-xl flex items-center gap-2">
          <ClipboardList className="h-5 w-5 text-secondary" aria-hidden="true" />
          Getting started
        </CardTitle>
        <CardDescription>
          {onboarding.is_ready_for_first_work
            ? 'Everything we need is in place. We can begin work on your file.'
            : 'These items must be complete before we can begin work on your file.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {onboarding.blockers.length > 0 && (
          <ul className="space-y-2">
            {onboarding.blockers.map((blocker) => (
              <li key={blocker.key} className="flex items-start gap-2 text-sm text-foreground">
                <Circle className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span>{blocker.label}</span>
              </li>
            ))}
          </ul>
        )}
        {checklist.length > 0 && (
          <div>
            <p className="text-sm font-medium text-foreground">{accepted} of {checklist.length} required documents accepted</p>
            <ul className="mt-2 space-y-1">
              {checklist.map((item) => (
                <li key={item.key} className="flex items-center gap-2 text-sm text-muted-foreground">
                  {item.completed
                    ? <CheckCircle className="h-4 w-4 text-success" aria-label="Accepted" />
                    : <Circle className="h-4 w-4" aria-label="Not yet accepted" />}
                  {item.label}
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ProgressCard({ progress }: { progress: Loaded['progress'] }) {
  const tiles = [
    { label: 'Items deleted', value: progress.outcomes.deleted },
    { label: 'Items updated', value: progress.outcomes.updated },
    { label: 'Open tasks for you', value: progress.tasks.open },
    { label: 'Credit reports reviewed', value: progress.report_history.pulls },
  ];
  return (
    <Card className="bg-card/80 backdrop-blur-sm border-border/50">
      <CardHeader>
        <CardTitle className="font-display text-xl flex items-center gap-2">
          <TrendingUp className="h-5 w-5 text-secondary" aria-hidden="true" />
          Progress
        </CardTitle>
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-2 gap-3">
          {tiles.map((tile) => (
            <div key={tile.label} className="rounded-lg border border-border/60 bg-muted/20 p-3">
              <dt className="text-xs text-muted-foreground">{tile.label}</dt>
              <dd className="mt-1 font-display text-2xl text-foreground">{tile.value}</dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
}

/** The portal Overview tab. All data arrives from the server loader; only actions call the API. */
export default function PortalOverview({ overview }: { overview: Overview }) {
  const router = useRouter();
  const [uploadOpen, setUploadOpen] = React.useState(false);

  if (!overview.has_client) {
    return (
      <div className="container mx-auto px-4 py-8 md:px-6">
        <EmptyState
          icon={Briefcase}
          title="Your portal is being set up"
          description="We have not linked your account to a client file yet. If you were expecting to see your file, please contact our team."
          action={{ label: 'Contact us', href: '/contact' }}
        />
      </div>
    );
  }

  return (
    <div className="container mx-auto space-y-6 px-4 py-8 md:px-6">
      <PortalLetterApprovals />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_23rem] lg:items-start">
        <div className="min-w-0 space-y-6">
          <EngagementCard overview={overview} />
          <OnboardingCard onboarding={overview.onboarding} />
          <ProgressCard progress={overview.progress} />
          <PortalDisputes disputes={overview.disputes} disputeStats={overview.dispute_stats} />
          <PortalScoreHistory scoreHistory={overview.score_history} scoreSummary={overview.score_summary} />
        </div>
        <div className="min-w-0 space-y-6">
          <PortalTasks tasks={overview.tasks} />
          <PortalHighRiskConfirmations />
          <PortalDocuments documents={overview.documents} limit={3} onUpload={() => setUploadOpen(true)} />
        </div>
      </div>
      <PortalUploadModal open={uploadOpen} onClose={() => setUploadOpen(false)} onUploadComplete={() => router.refresh()} />
    </div>
  );
}
