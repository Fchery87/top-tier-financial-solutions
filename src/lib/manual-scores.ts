import { z } from 'zod';

const score = z.number().int().min(300).max(850).optional();

function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return parsed.getUTCFullYear() === y && parsed.getUTCMonth() === m - 1 && parsed.getUTCDate() === d;
}

/**
 * Latest calendar date on Earth right now (UTC+14). A date after this is truly in the future; a staff member's
 * local "today" is never later, so it is never rejected.
 */
export function latestEarthDate(now: Date = new Date()): string {
  return new Date(now.getTime() + 14 * 3_600_000).toISOString().slice(0, 10);
}

/** Staff-entered scores. The date may not be later than today anywhere on Earth (string compare of YYYY-MM-DD). */
export const manualScoreSchema = z
  .object({
    recordedOn: z.string().refine(isRealDate, 'Use a real date (YYYY-MM-DD)'),
    transunion: score,
    experian: score,
    equifax: score,
    sourceLabel: z.string().trim().min(1).max(80),
    note: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.recordedOn <= latestEarthDate(), { path: ['recordedOn'], message: 'Date cannot be in the future' })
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

const isoDay = (date: Date) => date.toISOString().slice(0, 10);

/** Rounds and deletions in date order. Same-day markers of one kind merge into one label. */
export function scoreMarkers(
  rounds: Array<{ round: number; sentAt: Date }>,
  deletions: Array<{ responseDate: Date; creditorName: string | null }>,
): ScoreMarker[] {
  const roundsByDay = new Map<string, number[]>();
  for (const r of rounds) roundsByDay.set(isoDay(r.sentAt), [...(roundsByDay.get(isoDay(r.sentAt)) ?? []), r.round]);
  const deletionsByDay = new Map<string, Array<string | null>>();
  for (const d of deletions) deletionsByDay.set(isoDay(d.responseDate), [...(deletionsByDay.get(isoDay(d.responseDate)) ?? []), d.creditorName]);

  const markers: ScoreMarker[] = [];
  for (const [date, list] of roundsByDay) {
    const sorted = [...new Set(list)].sort((a, b) => a - b);
    markers.push({ date, kind: 'round', label: sorted.length === 1 ? `Round ${sorted[0]} sent` : `Rounds ${sorted.join(', ')} sent` });
  }
  for (const [date, names] of deletionsByDay) {
    const named = [...new Set(names.filter((n): n is string => Boolean(n)))];
    const label = names.length === 1
      ? (named[0] ? `Deleted: ${named[0]}` : 'Deleted item')
      : named.length === names.length && named.length <= 3
        ? `Deleted: ${named.join(', ')}`
        : `Deleted ${names.length} items`;
    markers.push({ date, kind: 'deletion', label });
  }
  return markers.sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind));
}

/**
 * Average-score change from the oldest to the newest row, whatever order the rows arrive in.
 * Rows without an average are skipped. Returns 0 with fewer than two usable rows.
 */
export function scoreChangeOf(rows: Array<{ average_score: number | null; recorded_at: string | null }>): number {
  const usable = rows
    .filter((row): row is { average_score: number; recorded_at: string } => row.average_score !== null && row.recorded_at !== null)
    .sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
  return usable.length < 2 ? 0 : usable[usable.length - 1].average_score - usable[0].average_score;
}
