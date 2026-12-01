'use client';

import * as React from 'react';
import Link from 'next/link';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { FEED_DEFAULT_LIMIT, type FeedEntry, type FeedKind, type FeedPage } from '@/lib/communications-feed';

/** Kind is conveyed by this text label, never by colour or icon alone. */
export const FEED_KIND_LABELS: Record<FeedKind, string> = {
  message_in: 'Message from client',
  message_out: 'Message to client',
  email: 'Email',
  request: 'Request',
  agreement: 'Agreement',
  document: 'Document',
  note: 'Note',
};

function formatWhen(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.toLocaleString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })} UTC`;
}

/** The entries as a list. React escapes every string, so titles and previews render as plain text. */
export function FeedList({ entries, label = 'Communications' }: { entries: FeedEntry[]; label?: string }) {
  return (
    <ul aria-label={label} className="divide-y divide-border">
      {entries.map((entry) => (
        <li key={entry.id} className="min-w-0 py-3 first:pt-0 last:pb-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="rounded border border-border bg-muted px-1.5 py-0.5 font-medium text-foreground">
              {FEED_KIND_LABELS[entry.kind]}
            </span>
            <time dateTime={entry.at}>{formatWhen(entry.at)}</time>
          </div>
          <p className="mt-1 break-words text-sm font-medium">{entry.title}</p>
          {entry.detail && <p className="break-words text-sm text-muted-foreground">{entry.detail}</p>}
          {entry.href && (
            <Link href={entry.href} className="mt-1 inline-block text-xs text-secondary underline-offset-4 hover:underline">
              Open <span className="sr-only">{FEED_KIND_LABELS[entry.kind]}: {entry.title}</span>
            </Link>
          )}
        </li>
      ))}
    </ul>
  );
}

interface CommunicationsFeedProps {
  clientId: string;
  initial: FeedPage;
  /** Changing this value reloads the first page (used after a message is sent). */
  reloadToken?: number;
  pageSize?: number;
}

export function CommunicationsFeed({ clientId, initial, reloadToken = 0, pageSize = FEED_DEFAULT_LIMIT }: CommunicationsFeedProps) {
  const [entries, setEntries] = React.useState<FeedEntry[]>(initial.entries);
  const [nextBefore, setNextBefore] = React.useState<string | null>(initial.nextBefore);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const firstToken = React.useRef(reloadToken);

  const fetchPage = React.useCallback(async (before: string | null): Promise<FeedPage> => {
    const query = new URLSearchParams({ limit: String(pageSize) });
    if (before) query.set('before', before);
    const response = await fetch(`/api/workspace/clients/${encodeURIComponent(clientId)}/feed?${query.toString()}`);
    if (!response.ok) throw new Error('Could not load communications. Try again.');
    return (await response.json()) as FeedPage;
  }, [clientId, pageSize]);

  React.useEffect(() => {
    if (reloadToken === firstToken.current) return;
    firstToken.current = reloadToken;
    let cancelled = false;
    fetchPage(null)
      .then((page) => {
        if (cancelled) return;
        setEntries(page.entries);
        setNextBefore(page.nextBefore);
        setError(null);
      })
      .catch((e: unknown) => { if (!cancelled) setError(e instanceof Error ? e.message : 'Could not load communications.'); });
    return () => { cancelled = true; };
  }, [reloadToken, fetchPage]);

  const loadOlder = async () => {
    if (!nextBefore || loading) return;
    setLoading(true);
    setError(null);
    try {
      const page = await fetchPage(nextBefore);
      // A page can repeat rows that share the cursor's timestamp, so drop entries already shown.
      setEntries((current) => {
        const seen = new Set(current.map((e) => e.id));
        return [...current, ...page.entries.filter((e) => !seen.has(e.id))];
      });
      setNextBefore(page.nextBefore);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load communications. Try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-w-0 space-y-3">
      {entries.length === 0 ? (
        <p className="text-sm text-muted-foreground">No communications yet.</p>
      ) : (
        <FeedList entries={entries} />
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {nextBefore && (
        <Button type="button" variant="outline" size="sm" onClick={loadOlder} disabled={loading} aria-busy={loading}>
          {loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
          {loading ? 'Loading' : 'Load older'}
        </Button>
      )}
    </div>
  );
}
