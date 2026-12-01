import { z } from 'zod';

const score = z.number().int().min(300).max(850).optional();

function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return parsed.getUTCFullYear() === y && parsed.getUTCMonth() === m - 1 && parsed.getUTCDate() === d;
}

/** Staff-entered scores. The date is compared with today in UTC (string compare of YYYY-MM-DD). */
export const manualScoreSchema = z
  .object({
    recordedOn: z.string().refine(isRealDate, 'Use a real date (YYYY-MM-DD)'),
    transunion: score,
    experian: score,
    equifax: score,
    sourceLabel: z.string().trim().min(1).max(80),
    note: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.recordedOn <= new Date().toISOString().slice(0, 10), { path: ['recordedOn'], message: 'Date cannot be in the future' })
  .refine((v) => [v.transunion, v.experian, v.equifax].some((s) => s !== undefined), { path: ['transunion'], message: 'Enter at least one score' });

export type ManualScoreInput = z.infer<typeof manualScoreSchema>;

/** Noon UTC on the chosen day, so the stored date reads the same in every US time zone. */
export function manualRecordedAt(recordedOn: string): Date {
  return new Date(`${recordedOn}T12:00:00.000Z`);
}

export function averageOf(scores: Array<number | null | undefined>): number | null {
  const present = scores.filter((s): s is number => typeof s === 'number');
  return present.length === 0 ? null : Math.round(present.reduce((a, b) => a + b, 0) / present.length);
}

export interface ScoreMarker {
  date: string;
  kind: 'round' | 'deletion';
  label: string;
}

export function scoreMarkers(
  rounds: Array<{ round: number; sentAt: Date }>,
  deletions: Array<{ responseDate: Date; creditorName: string | null }>,
): ScoreMarker[] {
  const markers: ScoreMarker[] = [
    ...rounds.map((r) => ({ date: r.sentAt.toISOString().slice(0, 10), kind: 'round' as const, label: `Round ${r.round} sent` })),
    ...deletions.map((d) => ({
      date: d.responseDate.toISOString().slice(0, 10),
      kind: 'deletion' as const,
      label: d.creditorName ? `Deleted: ${d.creditorName}` : 'Deleted item',
    })),
  ];
  return markers.sort((a, b) => a.date.localeCompare(b.date));
}
