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
  const nextBefore = all.length > entries.length && last ? new Date(last.at).toISOString() : null;
  return { entries, nextBefore };
}

/** A short plain-text preview: tags removed, email addresses redacted, whitespace collapsed, capped at 120 characters. */
export function toPreview(value: string | null | undefined, options: { firstLineOnly?: boolean; max?: number } = {}): string {
  if (!value) return '';
  const max = options.max ?? PREVIEW_MAX_LENGTH;
  let text = value.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<[^>]*>/g, ' ');
  if (options.firstLineOnly) text = text.split(/\r?\n/).find((line) => line.trim().length > 0) ?? '';
  text = text
    .replace(/[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+/g, '[email removed]')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}
