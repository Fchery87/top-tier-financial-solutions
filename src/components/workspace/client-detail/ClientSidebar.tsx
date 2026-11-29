import Link from 'next/link';
import { stageCaption } from '@/lib/client-workspace/stages';
import type { ClientSummary } from '@/lib/client-workspace/loaders';

const BUREAUS = [
  { key: 'experian', label: 'Experian' },
  { key: 'equifax', label: 'Equifax' },
  { key: 'transunion', label: 'TransUnion' },
] as const;

const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

function ScoreRow({ label, score, change }: { label: string; score: number | null; change: number | null }) {
  const shown = score ?? '—';
  const changeText = change === null ? '—' : change === 0 ? '0' : change > 0 ? `+${change}` : `−${Math.abs(change)}`;
  const spoken =
    change === null ? 'no change data' : change === 0 ? 'no change since first report' : `${change > 0 ? 'up' : 'down'} ${Math.abs(change)} since first report`;
  return (
    <li aria-label={`${label} ${shown}, ${spoken}`} className="flex items-baseline justify-between text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="tabular-nums">
        <span className="font-medium">{shown}</span> <span className="text-xs text-muted-foreground">{changeText}</span>
      </span>
    </li>
  );
}

function SidebarBody({ summary }: { summary: ClientSummary }) {
  return (
    <div className="space-y-4 text-sm">
      <dl className="space-y-1">
        <div><dt className="sr-only">Email</dt><dd className="break-all">{summary.email}</dd></div>
        {summary.phone && <div><dt className="sr-only">Phone</dt><dd>{summary.phone}</dd></div>}
        <div className="flex gap-1">
          <dt className="text-muted-foreground">Assigned to:</dt>
          <dd>{summary.assignedTo ? summary.assignedTo.name : 'Unassigned'}</dd>
        </div>
      </dl>
      <div>
        <h3 className="mb-1 font-mono text-[10px] uppercase tracking-[0.18em] text-muted-foreground">Scores</h3>
        <ul className="space-y-1">
          {BUREAUS.map(({ key, label }) => (
            <ScoreRow key={key} label={label} score={summary.scores[key]} change={summary.scores.changeSinceFirst[key]} />
          ))}
        </ul>
      </div>
      <div className="flex items-baseline justify-between">
        <span className="text-muted-foreground">Balance due</span>
        <span className="font-medium tabular-nums">{currency.format(summary.balanceDueCents / 100)}</span>
      </div>
      {summary.nextAction && (
        <div>
          <h3 className="mb-1 font-mono text-[10px] uppercase tracking-[0.18em] text-muted-foreground">Next action</h3>
          <Link href={summary.nextAction.href} className="font-medium text-secondary underline underline-offset-2">
            {summary.nextAction.label}
          </Link>
        </div>
      )}
    </div>
  );
}

export function ClientSidebar({ summary }: { summary: ClientSummary }) {
  const stage = summary.engagement ? stageCaption(summary.engagement.stage) : 'No active engagement';
  return (
    <aside aria-label="Client summary" className="lg:sticky lg:top-20 lg:self-start">
      <details className="rounded-md border border-border p-3 lg:hidden">
        <summary className="cursor-pointer space-y-0.5">
          <span className="block font-medium">{summary.name}</span>
          <span className="block text-xs text-muted-foreground">{stage}</span>
          {summary.nextAction && <span className="block text-xs">Next: {summary.nextAction.label}</span>}
        </summary>
        <div className="mt-3">
          <SidebarBody summary={summary} />
        </div>
      </details>
      <div className="hidden space-y-3 rounded-md border border-border p-4 lg:block">
        <div>
          <h2 className="font-display text-lg font-semibold">{summary.name}</h2>
          <p className="text-xs text-muted-foreground">{stage}</p>
        </div>
        <SidebarBody summary={summary} />
      </div>
    </aside>
  );
}
