'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/Button';

export type ServiceTypeOption = 'credit_restoration' | 'credit_audit';

export interface StageOption {
  value: string;
  label: string;
  /** Entering this stage from an earlier one runs the Compliance Gate. */
  gated: boolean;
}

const SERVICE_TYPE_LABELS: Record<ServiceTypeOption, string> = {
  credit_restoration: 'Credit Restoration',
  credit_audit: 'Credit Audit',
};

const selectClass = 'h-9 min-w-0 rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

function humanize(key: string): string {
  const words = key.replace(/_/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

async function readRefusal(response: Response, fallback: string): Promise<{ message: string; blockers: string[] }> {
  const body = await response.json().catch(() => null) as { error?: unknown; blocking_checks?: unknown } | null;
  const message = typeof body?.error === 'string' && body.error ? body.error : fallback;
  // Compliance Gate check keys (fee_terms_disclosed) read as plain words.
  const blockers = Array.isArray(body?.blocking_checks)
    ? body.blocking_checks.filter((item): item is string => typeof item === 'string').map(humanize)
    : [];
  return { message, blockers };
}

/**
 * Staff controls under the stepper: move the engagement to another lifecycle stage (the server runs the Compliance
 * Gate and answers 409 with its blockers) and open another engagement. Every refusal is shown, never swallowed.
 */
export function StageControls({
  clientId,
  engagementId,
  stage,
  stageOptions,
  activeServiceTypes,
}: {
  clientId: string;
  engagementId: string | null;
  stage: string | null;
  stageOptions: StageOption[];
  activeServiceTypes: ServiceTypeOption[];
}) {
  const router = useRouter();
  const fieldId = React.useId();
  const [target, setTarget] = React.useState(stage ?? '');
  const [busy, setBusy] = React.useState<'move' | 'open' | null>(null);
  const [refusal, setRefusal] = React.useState<{ message: string; blockers: string[] } | null>(null);
  const openable = (Object.keys(SERVICE_TYPE_LABELS) as ServiceTypeOption[]).filter((type) => !activeServiceTypes.includes(type));
  const [chosenType, setNewType] = React.useState<ServiceTypeOption | ''>(openable[0] ?? '');
  // After a refresh the chosen type may already be open; fall back to the first type still openable.
  const newType = chosenType && openable.includes(chosenType) ? chosenType : (openable[0] ?? '');

  React.useEffect(() => setTarget(stage ?? ''), [stage]);

  const moveStage = async () => {
    if (!engagementId || !target || target === stage) return;
    setBusy('move');
    setRefusal(null);
    try {
      const response = await fetch('/api/workspace/service-engagements', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: engagementId, lifecycle_stage: target }),
      });
      if (!response.ok) {
        const details = await readRefusal(response, 'Failed to change the stage');
        setRefusal(details);
        toast.error(details.message);
        return;
      }
      toast.success('Stage updated');
      router.refresh();
    } catch {
      toast.error('Failed to change the stage');
    } finally {
      setBusy(null);
    }
  };

  const openEngagement = async () => {
    if (!newType) return;
    setBusy('open');
    setRefusal(null);
    try {
      const response = await fetch('/api/workspace/service-engagements', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: clientId, service_type: newType }),
      });
      if (!response.ok) {
        const details = await readRefusal(response, 'Failed to open the engagement');
        setRefusal(details);
        toast.error(details.message);
        return;
      }
      toast.success(`${SERVICE_TYPE_LABELS[newType]} engagement opened`);
      router.refresh();
    } catch {
      toast.error('Failed to open the engagement');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
        {engagementId && (
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`${fieldId}-stage`} className="text-xs font-medium text-muted-foreground">Lifecycle stage</label>
            <div className="flex gap-2">
              <select
                id={`${fieldId}-stage`}
                className={selectClass}
                value={target}
                onChange={(event) => setTarget(event.target.value)}
                disabled={busy !== null}
              >
                {stageOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}{option.gated ? ' (Compliance Gate)' : ''}
                  </option>
                ))}
              </select>
              <Button size="sm" onClick={() => void moveStage()} disabled={busy !== null || !target || target === stage}>
                {busy === 'move' && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
                Move stage
              </Button>
            </div>
          </div>
        )}
        {openable.length > 0 && (
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`${fieldId}-open`} className="text-xs font-medium text-muted-foreground">New engagement</label>
            <div className="flex gap-2">
              <select
                id={`${fieldId}-open`}
                className={selectClass}
                value={newType}
                onChange={(event) => setNewType(event.target.value as ServiceTypeOption)}
                disabled={busy !== null}
              >
                {openable.map((type) => <option key={type} value={type}>{SERVICE_TYPE_LABELS[type]}</option>)}
              </select>
              <Button size="sm" variant="outline" onClick={() => void openEngagement()} disabled={busy !== null || !newType}>
                {busy === 'open' && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
                Open engagement
              </Button>
            </div>
          </div>
        )}
      </div>
      {refusal && (
        <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          <p className="font-medium">{refusal.message}</p>
          {refusal.blockers.length > 0 && (
            <ul className="mt-1 list-disc pl-5">
              {refusal.blockers.map((blocker) => <li key={blocker}>{blocker}</li>)}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
