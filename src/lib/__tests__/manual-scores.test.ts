import { afterEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { averageOf, latestEarthDate, manualRecordedAt, manualScoreSchema, scoreChangeOf, scoreMarkers } from '@/lib/manual-scores';
import { excludeManualScores } from '@/lib/client-visible-scores';

const today = new Date().toISOString().slice(0, 10);

describe('manual scores', () => {
  it('needs at least one score in range', () => {
    expect(manualScoreSchema.safeParse({ recordedOn: today, sourceLabel: 'Client app' }).success).toBe(false);
    expect(manualScoreSchema.safeParse({ recordedOn: today, experian: 900, sourceLabel: 'Client app' }).success).toBe(false);
    expect(manualScoreSchema.safeParse({ recordedOn: today, experian: 299, sourceLabel: 'Client app' }).success).toBe(false);
    expect(manualScoreSchema.safeParse({ recordedOn: today, experian: 640, sourceLabel: 'Client app' }).success).toBe(true);
  });
  it('rejects a future date and malformed dates', () => {
    expect(manualScoreSchema.safeParse({ recordedOn: '2999-01-01', experian: 640, sourceLabel: 'x' }).success).toBe(false);
    expect(manualScoreSchema.safeParse({ recordedOn: '2026-02-31', experian: 640, sourceLabel: 'x' }).success).toBe(false);
    expect(manualScoreSchema.safeParse({ recordedOn: 'yesterday', experian: 640, sourceLabel: 'x' }).success).toBe(false);
  });
  it('validates label and note lengths', () => {
    expect(manualScoreSchema.safeParse({ recordedOn: today, experian: 640, sourceLabel: '' }).success).toBe(false);
    expect(manualScoreSchema.safeParse({ recordedOn: today, experian: 640, sourceLabel: 'x'.repeat(81) }).success).toBe(false);
    expect(manualScoreSchema.safeParse({ recordedOn: today, experian: 640, sourceLabel: 'x', note: 'n'.repeat(501) }).success).toBe(false);
    expect(manualScoreSchema.safeParse({ recordedOn: today, experian: 640.5, sourceLabel: 'x' }).success).toBe(false);
  });
  it('stores the date at noon UTC so it never shifts a day', () => {
    expect(manualRecordedAt('2026-03-01').toISOString()).toBe('2026-03-01T12:00:00.000Z');
  });
  it('averages only present scores', () => {
    expect(averageOf([640, null, 661])).toBe(651);
    expect(averageOf([null, undefined])).toBeNull();
  });
  it('builds round and deletion markers in date order', () => {
    expect(scoreMarkers(
      [{ round: 1, sentAt: new Date('2026-01-05T00:00:00Z') }],
      [{ responseDate: new Date('2026-02-10T00:00:00Z'), creditorName: 'Midland' }],
    )).toEqual([
      { date: '2026-01-05', kind: 'round', label: 'Round 1 sent' },
      { date: '2026-02-10', kind: 'deletion', label: 'Deleted: Midland' },
    ]);
  });
});

describe('future-date boundary', () => {
  afterEach(() => vi.useRealTimers());
  const ok = (recordedOn: string) => manualScoreSchema.safeParse({ recordedOn, experian: 640, sourceLabel: 'x' }).success;

  it('accepts a US-evening local today that is already tomorrow in UTC', () => {
    vi.useFakeTimers({ now: new Date('2026-03-01T03:00:00Z') }); // 10pm Feb 28 in New York
    expect(ok('2026-02-28')).toBe(true);
    expect(ok('2026-03-01')).toBe(true);
    expect(ok('2026-03-02')).toBe(false);
  });
  it('allows up to the latest calendar date on Earth (UTC+14) and no further', () => {
    vi.useFakeTimers({ now: new Date('2026-03-01T10:30:00Z') });
    expect(latestEarthDate()).toBe('2026-03-02');
    expect(ok('2026-03-02')).toBe(true);
    expect(ok('2026-03-03')).toBe(false);
  });
});

describe('score change and marker grouping', () => {
  it('computes newest minus oldest regardless of input order', () => {
    const rows = [
      { average_score: 600, recorded_at: '2026-01-01T12:00:00Z' },
      { average_score: 640, recorded_at: '2026-03-01T12:00:00Z' },
      { average_score: 620, recorded_at: '2026-02-01T12:00:00Z' },
    ];
    expect(scoreChangeOf(rows)).toBe(40);
    expect(scoreChangeOf([...rows].reverse())).toBe(40);
    expect(scoreChangeOf([{ average_score: 700, recorded_at: '2026-01-01T12:00:00Z' }, { average_score: 650, recorded_at: '2026-02-01T12:00:00Z' }])).toBe(-50);
    expect(scoreChangeOf(rows.slice(0, 1))).toBe(0);
  });
  it('merges same-day markers of one kind', () => {
    const day = new Date('2026-02-10T00:00:00Z');
    expect(scoreMarkers([{ round: 2, sentAt: day }, { round: 1, sentAt: day }], [
      { responseDate: day, creditorName: 'Midland' }, { responseDate: day, creditorName: 'Capital One' },
    ])).toEqual([
      { date: '2026-02-10', kind: 'deletion', label: 'Deleted: Midland, Capital One' },
      { date: '2026-02-10', kind: 'round', label: 'Rounds 1, 2 sent' },
    ]);
    const many = ['A', 'B', 'C', 'D'].map((creditorName) => ({ responseDate: day, creditorName }));
    expect(scoreMarkers([], many)[0].label).toBe('Deleted 4 items');
  });
});

describe('client-visible scores', () => {
  it('excludes manual_entry rows but keeps null-source rows', () => {
    const query = new PgDialect().sqlToQuery(excludeManualScores());
    expect(query.sql).toContain('"credit_score_history"."source"');
    expect(query.sql).toContain('is null');
    expect(query.params).toContain('manual_entry');
  });
});
