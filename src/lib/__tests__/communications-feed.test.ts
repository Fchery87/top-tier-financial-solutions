import { describe, expect, it } from 'vitest';
import { mergeFeed, toPreview, type FeedEntry } from '@/lib/communications-feed';

const entry = (id: string, at: string, kind: FeedEntry['kind'] = 'email'): FeedEntry => ({ id, at, kind, title: id, detail: null, href: null });

describe('mergeFeed', () => {
  it('merges sources newest first and cuts at the limit', () => {
    const result = mergeFeed([
      [entry('m1', '2026-12-03T10:00:00Z', 'message_in'), entry('m2', '2026-12-01T10:00:00Z', 'message_out')],
      [entry('e1', '2026-12-02T10:00:00Z')],
    ], 2);
    expect(result.entries.map((e) => e.id)).toEqual(['m1', 'e1']);
    expect(result.nextBefore).toBe('2026-12-02T10:00:00.000Z');
  });

  it('returns no cursor when everything fits', () => {
    expect(mergeFeed([[entry('a', '2026-12-01T00:00:00Z')]], 5).nextBefore).toBeNull();
  });

  it('breaks ties by id so paging is stable', () => {
    const result = mergeFeed([[entry('b', '2026-12-01T00:00:00Z'), entry('a', '2026-12-01T00:00:00Z')]], 5);
    expect(result.entries.map((e) => e.id)).toEqual(['b', 'a']);
  });

  it('orders ties the same whatever the source order', () => {
    const a = entry('a', '2026-12-01T00:00:00Z');
    const b = entry('b', '2026-12-01T00:00:00Z');
    expect(mergeFeed([[a], [b]], 5).entries).toEqual(mergeFeed([[b], [a]], 5).entries);
  });

  it('handles empty input', () => {
    expect(mergeFeed([], 5)).toEqual({ entries: [], nextBefore: null });
    expect(mergeFeed([[], []], 5)).toEqual({ entries: [], nextBefore: null });
  });

  it('has no cursor when the entries exactly fill the limit, and one when a single entry is left over', () => {
    const three = [entry('a', '2026-12-03T00:00:00Z'), entry('b', '2026-12-02T00:00:00Z'), entry('c', '2026-12-01T00:00:00Z')];
    expect(mergeFeed([three], 3).nextBefore).toBeNull();
    const cut = mergeFeed([three], 2);
    expect(cut.entries).toHaveLength(2);
    expect(cut.nextBefore).toBe('2026-12-02T00:00:00.000Z');
  });

  it('merges many sources into one ordered list', () => {
    const sources = Array.from({ length: 7 }, (_, s) =>
      Array.from({ length: 4 }, (_, i) => entry(`s${s}-${i}`, new Date(Date.UTC(2026, 11, 1, i * 7 + s)).toISOString())));
    const result = mergeFeed(sources, 10);
    expect(result.entries).toHaveLength(10);
    const times = result.entries.map((e) => Date.parse(e.at));
    expect(times).toEqual([...times].sort((x, y) => y - x));
    expect(result.nextBefore).toBe(result.entries[9].at);
  });

  it('does not mutate its inputs', () => {
    const source = [entry('a', '2026-12-01T00:00:00Z'), entry('b', '2026-12-02T00:00:00Z')];
    mergeFeed([source], 1);
    expect(source.map((e) => e.id)).toEqual(['a', 'b']);
  });
});

describe('toPreview', () => {
  it('strips HTML, collapses whitespace and caps the length', () => {
    expect(toPreview('<p>Hello <b>there</b></p>\n\n  friend')).toBe('Hello there friend');
    const long = toPreview('x'.repeat(500));
    expect(long.length).toBeLessThanOrEqual(120);
    expect(long.endsWith('…')).toBe(true);
  });

  it('removes script content and email addresses', () => {
    expect(toPreview('Hi <script>alert(1)</script>mail ada@example.com now')).toBe('Hi mail [email removed] now');
  });

  it('can keep only the first line', () => {
    expect(toPreview('Title line\nsecond line', { firstLineOnly: true })).toBe('Title line');
  });

  it('returns an empty string for empty input', () => {
    expect(toPreview(null)).toBe('');
  });
});
