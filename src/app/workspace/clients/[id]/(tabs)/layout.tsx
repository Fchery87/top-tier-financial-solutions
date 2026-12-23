import { notFound, redirect } from 'next/navigation';
import { loadClientSummary, WorkspaceAccessError } from '@/lib/client-workspace/loaders';
import { MFA_ENROLLMENT_PATH } from '@/lib/mfa';
import { ClientSidebar } from '@/components/workspace/client-detail/ClientSidebar';
import { StageStepper } from '@/components/workspace/client-detail/StageStepper';
import { ClientTabNav } from '@/components/workspace/client-detail/ClientTabNav';
import { ClientHeader } from '@/components/workspace/client-detail/ClientHeader';

export default async function ClientLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  let summary;
  try {
    summary = await loadClientSummary(id);
  } catch (error) {
    if (error instanceof WorkspaceAccessError) {
      redirect(error.mfaEnrollmentRequired ? MFA_ENROLLMENT_PATH : '/workspace');
    }
    throw error;
  }
  if (!summary) notFound();

  // summary.engagement.stage is the detailed EngagementLifecycleStage; the stepper groups it into six steps.
  return (
    <div className="grid gap-6 lg:grid-cols-[18rem_minmax(0,1fr)]">
      <ClientSidebar summary={summary} />
      <div className="min-w-0 space-y-4">
        <ClientHeader
          clientId={id}
          name={summary.name}
          hasAnalysis={summary.scores.transunion !== null || summary.scores.experian !== null || summary.scores.equifax !== null}
          scores={{ transunion: summary.scores.transunion, experian: summary.scores.experian, equifax: summary.scores.equifax }}
        />
        {summary.archivedAt && (
          <p role="status" className="rounded-md border border-warning/30 bg-warning/10 px-4 py-2 text-sm text-foreground">
            This client is archived. Its records are kept; restore it from the Clients list to work on it again.
          </p>
        )}
        <StageStepper
          stage={summary.engagement?.stage ?? null}
          round={summary.engagement?.round ?? null}
          clientId={id}
          engagementId={summary.engagement?.id ?? null}
          activeServiceTypes={summary.activeEngagements.map((engagement) => engagement.serviceType)}
          canManage={summary.canManageEngagements && !summary.archivedAt}
        />
        <ClientTabNav clientId={id} />
        {children}
      </div>
    </div>
  );
}
