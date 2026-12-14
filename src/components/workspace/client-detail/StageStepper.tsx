import { Check } from 'lucide-react';
import { StageControls, type ServiceTypeOption, type StageOption } from './StageControls';
import { COMPLIANCE_GATED_STAGES } from '@/lib/client-workspace/gated-stages';
import {
  ENGAGEMENT_LIFECYCLE_STAGES,
  STAGE_GROUPS,
  stageCaption,
  stageGroupFor,
  type EngagementLifecycleStage,
  type StageGroup,
} from '@/lib/client-workspace/stages';

const GROUP_LABELS: Record<StageGroup, string> = {
  lead: 'Lead',
  consultation: 'Consultation',
  agreement: 'Agreement',
  onboarding: 'Onboarding',
  active: 'Active',
  completed: 'Completed',
};

const STAGE_OPTIONS: StageOption[] = ENGAGEMENT_LIFECYCLE_STAGES.map((value) => ({
  value,
  label: stageCaption(value),
  gated: COMPLIANCE_GATED_STAGES.has(value),
}));

interface StageStepperProps {
  stage: EngagementLifecycleStage | null;
  round: number | null;
  /** With canManage, staff can move the stage and open engagements (service_engagements is canonical). */
  clientId?: string;
  engagementId?: string | null;
  activeServiceTypes?: ServiceTypeOption[];
  canManage?: boolean;
}

/** Six-step engagement progress. `stage` is the detailed lifecycle stage, grouped here into six steps. */
export function StageStepper({ stage, round, clientId, engagementId = null, activeServiceTypes = [], canManage = false }: StageStepperProps) {
  const controls = canManage && clientId ? (
    <StageControls
      clientId={clientId}
      engagementId={stage ? engagementId : null}
      stage={stage}
      stageOptions={STAGE_OPTIONS}
      activeServiceTypes={activeServiceTypes}
    />
  ) : null;

  if (!stage) {
    return (
      <div className="space-y-3">
        <p className="rounded-md border border-dashed border-border px-4 py-3 text-sm text-muted-foreground">
          No active engagement
        </p>
        {controls}
      </div>
    );
  }
  const currentGroup = stageGroupFor(stage);
  const currentIndex = STAGE_GROUPS.indexOf(currentGroup);

  return (
    <div className="space-y-3">
    <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Engagement progress">
      <ol aria-label="Engagement stages" className="flex min-w-max gap-2">
        {STAGE_GROUPS.map((group, index) => {
          const done = index < currentIndex;
          const current = index === currentIndex;
          return (
            <li
              key={group}
              aria-current={current ? 'step' : undefined}
              className={`flex min-w-32 flex-col gap-0.5 rounded-md border px-3 py-2 text-sm ${
                current ? 'border-secondary bg-secondary/10 font-medium' : 'border-border text-muted-foreground'
              }`}
            >
              <span className="flex items-center gap-1.5">
                {done && <Check className="h-4 w-4" aria-hidden="true" />}
                {GROUP_LABELS[group]}
                {done && <span className="sr-only">Done</span>}
              </span>
              {current && (
                <span className="text-xs text-muted-foreground">
                  {stageCaption(stage)}
                  {group === 'active' && round != null ? ` · Round ${round}` : ''}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </div>
    {controls}
    </div>
  );
}
