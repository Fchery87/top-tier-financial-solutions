'use client';

import * as React from 'react';
import { Copy, Download, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { toast } from 'sonner';
import { useRouter } from 'next/navigation';

type Packet = { narrative: string; timeline: Array<{ bureau: string; round: number | null; sent_at: string | null; tracking_number: string | null; outcome: string | null }>; findings: Array<{ bureau: string; text: string }> };

export function CfpbComplaintPacket({ disputeId }: { disputeId: string }) {
  const [packet, setPacket] = React.useState<Packet | null>(null);
  const [loading, setLoading] = React.useState(true);
  const router = useRouter();
  React.useEffect(() => {
    let active = true;
    void fetch(`/api/workspace/disputes/${encodeURIComponent(disputeId)}/cfpb-packet`, { method: 'POST' })
      .then(async response => {
        const data = await response.json() as { packet?: Packet; error?: string };
        if (!response.ok) throw Error(data.error || 'Could not load CFPB packet');
        if (active) setPacket(data.packet ?? null);
      })
      .catch(error => { if (active) toast.error(error instanceof Error ? error.message : 'Could not load CFPB packet'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [disputeId]);
  const copy = async () => {
    if (!packet) return;
    await navigator.clipboard.writeText(packet.narrative);
    toast.success('CFPB narrative copied');
  };
  if (loading) return <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />Preparing CFPB complaint packet…</p>;
  if (!packet) return null;
  return <section aria-labelledby="cfpb-packet-heading" className="space-y-3 rounded-lg border border-secondary/30 bg-secondary/5 p-4">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 id="cfpb-packet-heading" className="font-semibold">CFPB Complaint Packet</h3><div className="flex gap-2"><Button size="sm" variant="outline" onClick={() => void copy()}><Copy aria-hidden="true" className="mr-1 size-4" />Copy narrative</Button><Button size="sm" onClick={() => router.push(`/api/workspace/disputes/${encodeURIComponent(disputeId)}/cfpb-packet/pdf`)}><Download aria-hidden="true" className="mr-1 size-4" />Download Evidence Bundle PDF</Button></div></div>
    <label htmlFor="cfpb-narrative" className="text-sm font-medium">Portal-ready complaint narrative</label>
    <textarea id="cfpb-narrative" readOnly value={packet.narrative} className="min-h-48 w-full rounded-md border border-border bg-background p-3 text-sm" />
    <h4 className="text-sm font-semibold">Prior CRA chronology</h4>
    <div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr><th className="p-2">Bureau</th><th className="p-2">Round</th><th className="p-2">Sent</th><th className="p-2">Tracking</th><th className="p-2">Outcome</th></tr></thead><tbody>{packet.timeline.map(entry => <tr key={`${entry.bureau}-${entry.sent_at}-${entry.tracking_number}`} className="border-t border-border"><td className="p-2">{entry.bureau}</td><td className="p-2">{entry.round ?? '—'}</td><td className="p-2">{entry.sent_at?.slice(0, 10) ?? '—'}</td><td className="p-2">{entry.tracking_number ?? '—'}</td><td className="p-2">{entry.outcome ?? '—'}</td></tr>)}</tbody></table></div>
    <h4 className="text-sm font-semibold">For staff only: findings quoted in the narrative</h4>
    <p className="text-xs text-muted-foreground">For your review. The narrative above already quotes these. Do not copy this list or this heading into the complaint.</p>
    <ul className="list-disc space-y-1 pl-5 text-sm">{packet.findings.length ? packet.findings.map(finding => <li key={`${finding.bureau}-${finding.text}`}>{finding.bureau}: “{finding.text}”</li>) : <li>No findings are on record for this item, so the narrative points to the earlier disputes.</li>}</ul>
  </section>;
}
