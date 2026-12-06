import Link from 'next/link';
import { Button } from '@/components/ui/Button';
import type { NextRoundSummary } from '@/lib/next-round';

interface NextRoundTrayProps {
  clientId: string;
  /** The draft round the tab's adds go into; null when there is none or staff cannot read disputes. */
  round: NextRoundSummary | null | undefined;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/**
 * Sticky bar at the bottom of the Reports and Disputes tabs while the next-round list has items.
 * Letters are one per bureau, so the letter count is the number of distinct bureaus.
 */
export function NextRoundTray({ clientId, round }: NextRoundTrayProps) {
  if (!round || round.counts.items === 0) return null;
  const href = `/workspace/disputes/wizard?${new URLSearchParams({ client: clientId, cycle: round.cycleId }).toString()}`;
  return (
    <section
      aria-label="Next round"
      className="sticky bottom-0 z-20 mt-6 w-full max-w-full min-w-0 pb-[env(safe-area-inset-bottom)]"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-3 shadow-lg">
        <p className="min-w-0 text-sm font-medium">
          Round {round.cycleNumber} · {plural(round.counts.items, 'item')} · {plural(round.counts.letters, 'letter')}
        </p>
        <Button asChild className="min-h-11 w-full whitespace-normal text-center sm:w-auto">
          <Link href={href}>Review and generate letters</Link>
        </Button>
      </div>
    </section>
  );
}
