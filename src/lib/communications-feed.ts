/**
 * Pure parts of the client communications feed: the entry shape, merging and the plain-text preview. The database
 * loader lives in communications-feed-loader.ts so this file (and the browser components that import its types)
 * never pulls in the database client.
 */
export type FeedKind = 'message_in' | 'message_out' | 'email' | 'request' | 'agreement' | 'document' | 'note';

export interface FeedEntry {
  /** Opaque, unique per entry (source prefix plus row id); used as a React key and as the paging tie-break. */
  id: string;
  /** ISO timestamp. */
  at: string;
  kind: FeedKind;
  title: string;
  detail: string | null;
  /** A workspace path for the matching tab, or null. */
  href: string | null;
}

export interface FeedPage {
  entries: FeedEntry[];
  nextBefore: string | null;
}

export const PREVIEW_MAX_LENGTH = 120;

/** The one place the feed's page sizes are defined. */
export const FEED_DEFAULT_LIMIT = 30;
export const FEED_MAX_LIMIT = 50;
export const FEED_OVERVIEW_LIMIT = 5;

/**
 * A position in the merged feed: the entry's time (whole milliseconds) and its entry id. Entries are ordered by
 * (at, id) descending, so "everything older than this cursor" is well defined even when many entries share a time.
 * The wire form is the opaque string `<iso>|<id>`; a bare ISO string (no id) means "strictly older than this time".
 */
export interface FeedCursor { at: Date; id: string | null }

export function encodeCursor(entry: Pick<FeedEntry, 'at' | 'id'>): string {
  return `${new Date(entry.at).toISOString()}|${entry.id}`;
}

export function parseCursor(value: string): FeedCursor | null {
  const split = value.indexOf('|');
  const iso = split === -1 ? value : value.slice(0, split);
  const id = split === -1 ? null : value.slice(split + 1);
  if (id !== null && (id.length === 0 || id.length > 200)) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(iso)) return null;
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? null : { at, id };
}

/**
 * How one source (all of whose entry ids start with `<prefix>:`) is filtered at the cursor's exact millisecond:
 * 'none' = none of its rows at that instant are older than the cursor, 'all' = all of them are, and an object =
 * only rows whose row id is below `rowId`. Strictly older times are always included by the caller.
 */
export function sameInstantRule(prefix: string, cursor: FeedCursor): 'none' | 'all' | { rowIdBelow: string } {
  if (cursor.id === null) return 'none';
  const own = `${prefix}:`;
  if (cursor.id.startsWith(own)) return { rowIdBelow: cursor.id.slice(own.length) };
  return own < cursor.id ? 'all' : 'none';
}

/** Newest first, ties broken by id (descending) so the order is the same whatever order the sources come in. */
function compareEntries(a: FeedEntry, b: FeedEntry): number {
  const delta = Date.parse(b.at) - Date.parse(a.at);
  if (delta !== 0) return delta;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

export function mergeFeed(sources: FeedEntry[][], limit: number): FeedPage {
  const all = sources.flat().sort(compareEntries);
  const entries = all.slice(0, Math.max(0, limit));
  const last = entries[entries.length - 1];
  const nextBefore = all.length > entries.length && last ? encodeCursor(last) : null;
  return { entries, nextBefore };
}

/** A short plain-text preview: tags removed, email addresses redacted, whitespace collapsed, capped at 120 characters. */
export function toPreview(value: string | null | undefined, options: { firstLineOnly?: boolean; max?: number } = {}): string {
  if (!value) return '';
  const max = options.max ?? PREVIEW_MAX_LENGTH;
  let text = value.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<\/?[a-z][^>]*>/gi, ' ');
  if (options.firstLineOnly) text = text.split(/\r?\n/).find((line) => line.trim().length > 0) ?? '';
  text = text
    .replace(/[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+/g, '[email removed]')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}
