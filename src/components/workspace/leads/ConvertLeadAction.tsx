'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Loader2, UserPlus } from 'lucide-react';
import { Button } from '@/components/ui/Button';

const SERVICE_OPTIONS = [
  { value: 'credit_restoration', label: 'Credit Restoration' },
  { value: 'credit_audit', label: 'Credit Audit' },
] as const;

type ServiceType = (typeof SERVICE_OPTIONS)[number]['value'];

/**
 * Converts a lead through POST /api/workspace/leads/[id]/convert (client + first engagement + lead 'converted', in one
 * transaction) and opens the new client's workspace. A refusal (409 already converted, 403, 5xx) shows a toast.
 */
export function ConvertLeadAction({ leadId, onConverted, compact = false }: {
  leadId: string;
  onConverted?: () => void;
  compact?: boolean;
}) {
  const router = useRouter();
  const fieldId = React.useId();
  const [serviceType, setServiceType] = React.useState<ServiceType>('credit_restoration');
  const [converting, setConverting] = React.useState(false);

  const convert = async () => {
    setConverting(true);
    try {
      const response = await fetch(`/api/workspace/leads/${encodeURIComponent(leadId)}/convert`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ service_type: serviceType }),
      });
      const body = await response.json().catch(() => ({})) as { client_id?: string | null; error?: string };
      if (!response.ok || !body.client_id) {
        toast.error(body.error || 'Failed to convert the lead');
        return;
      }
      toast.success('Lead converted to a client');
      onConverted?.();
      router.push(`/workspace/clients/${body.client_id}`);
    } catch {
      toast.error('Failed to convert the lead');
    } finally {
      setConverting(false);
    }
  };

  return (
    <div className={compact ? 'flex items-end gap-2' : 'flex flex-col gap-2 sm:flex-row sm:items-end'}>
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={`${fieldId}-service`} className="text-xs font-medium text-muted-foreground">Service</label>
        <select
          id={`${fieldId}-service`}
          value={serviceType}
          onChange={(event) => setServiceType(event.target.value as ServiceType)}
          disabled={converting}
          className="h-9 rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {SERVICE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </div>
      <Button size="sm" onClick={() => void convert()} disabled={converting}>
        {converting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> : <UserPlus className="mr-2 h-4 w-4" aria-hidden="true" />}
        Convert to Client
      </Button>
    </div>
  );
}
