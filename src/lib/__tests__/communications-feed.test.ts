import { describe, expect, it } from 'vitest';
import { encodeCursor, mergeFeed, parseCursor, sameInstantRule, toPreview, type FeedCursor, type FeedEntry } from '@/lib/communications-feed';

const entry = (id: string, at: string, kind: FeedEntry['kind'] = 'email'): FeedEntry => ({ id, at, kind, title: id, detail: null, href: null });

describe('mergeFeed', () => {
  it('merges sources newest first and cuts at the limit', () => {
    const result = mergeFeed([
      [entry('m1', '2026-12-03T10:00:00Z', 'message_in'), entry('m2', '2026-12-01T10:00:00Z', 'message_out')],
      [entry('e1', '2026-12-02T10:00:00Z')],
    ], 2);
    expect(result.entries.map((e) => e.id)).toEqual(['m1', 'e1']);
    expect(result.nextBefore).toBe('2026-12-02T10:00:00.000Z|e1');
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
    expect(cut.nextBefore).toBe('2026-12-02T00:00:00.000Z|b');
  });

  it('merges many sources into one ordered list', () => {
    const sources = Array.from({ length: 7 }, (_, s) =>
      Array.from({ length: 4 }, (_, i) => entry(`s${s}-${i}`, new Date(Date.UTC(2026, 11, 1, i * 7 + s)).toISOString())));
    const result = mergeFeed(sources, 10);
    expect(result.entries).toHaveLength(10);
    const times = result.entries.map((e) => Date.parse(e.at));
    expect(times).toEqual([...times].sort((x, y) => y - x));
    expect(result.nextBefore).toBe(encodeCursor(result.entries[9]));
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

  it('keeps plain text between angle brackets that is not a tag', () => {
    expect(toPreview('score < 600, target > 650')).toBe('score < 600, target > 650');
  });

  it('returns an empty string for empty input', () => {
    expect(toPreview(null)).toBe('');
  });
});

describe('cursor', () => {
  it('round-trips and rejects malformed values', () => {
    const cursor = parseCursor(encodeCursor({ at: '2026-12-02T10:00:00.123Z', id: 'note:abc|def' }));
    expect(cursor).toEqual({ at: new Date('2026-12-02T10:00:00.123Z'), id: 'note:abc|def' });
    expect(parseCursor('2026-12-02T10:00:00.000Z')).toEqual({ at: new Date('2026-12-02T10:00:00.000Z'), id: null });
    for (const bad of ['', 'yesterday', '2026-12-02T10:00:00.000Z|', '|x', '2026-12-02']) expect(parseCursor(bad)).toBeNull();
  });

  it('decides which same-instant rows of a source are older than the cursor', () => {
    const cursor: FeedCursor = { at: new Date('2026-12-01T00:00:00Z'), id: 'email:m' };
    expect(sameInstantRule('email', cursor)).toEqual({ rowIdBelow: 'm' });
    expect(sameInstantRule('document-uploaded', cursor)).toBe('all'); // sorts below 'email:' in id order
    expect(sameInstantRule('note', cursor)).toBe('none');
    expect(sameInstantRule('agreement-sent', cursor)).toBe('all');
    expect(sameInstantRule('email', { ...cursor, id: null })).toBe('none');
  });

  // The loader applies the same rule in SQL; this pages an in-memory copy of the sources the same way.
  it('pages through more tied entries than the limit exactly once, in order, across sources', () => {
    const T = '2026-12-01T10:00:00.000Z';
    const universe: Record<string, FeedEntry[]> = {
      message: ['m1', 'm2', 'm3'].map((r) => entry(`message:${r}`, T, 'message_in')),
      email: ['e1', 'e2'].map((r) => entry(`email:${r}`, T)),
      'request-opened': ['r1', 'r2'].map((r) => entry(`request-opened:${r}`, T, 'request')),
      note: [entry('note:n1', T, 'note'), entry('note:n0', '2026-11-30T10:00:00.000Z', 'note')],
    };
    const fetchSource = (prefix: string, cursor: FeedCursor | null, take: number): FeedEntry[] => {
      const rows = universe[prefix].filter((e) => {
        if (!cursor) return true;
        const at = Date.parse(e.at);
        if (at < cursor.at.getTime()) return true;
        if (at > cursor.at.getTime()) return false;
        const rule = sameInstantRule(prefix, cursor);
        return rule === 'all' || (typeof rule === 'object' && e.id.slice(prefix.length + 1) < rule.rowIdBelow);
      });
      return rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || (a.id < b.id ? 1 : -1)).slice(0, take);
    };
    const seen: string[] = [];
    let cursor: FeedCursor | null = null;
    for (let guard = 0; guard < 20; guard++) {
      const page = mergeFeed(Object.keys(universe).map((p) => fetchSource(p, cursor, 3)), 2);
      seen.push(...page.entries.map((e) => e.id));
      if (!page.nextBefore) break;
      cursor = parseCursor(page.nextBefore);
    }
    const all = Object.values(universe).flat();
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toHaveLength(all.length);
    expect(seen).toEqual(mergeFeed([all], 100).entries.map((e) => e.id));
  });
});
