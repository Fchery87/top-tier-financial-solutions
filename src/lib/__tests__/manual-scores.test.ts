import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { averageOf, manualRecordedAt, manualScoreSchema, scoreMarkers } from '@/lib/manual-scores';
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

describe('client-visible scores', () => {
  it('excludes manual_entry rows but keeps null-source rows', () => {
    const query = new PgDialect().sqlToQuery(excludeManualScores());
    expect(query.sql).toContain('"credit_score_history"."source"');
    expect(query.sql).toContain('is null');
    expect(query.params).toContain('manual_entry');
  });
});
