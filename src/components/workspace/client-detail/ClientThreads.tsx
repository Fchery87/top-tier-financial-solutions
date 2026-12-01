'use client';

import * as React from 'react';
import { Loader2, Send } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';

interface Thread { id: string; subject: string; status: string | null; last_message_at: string | null; unread_by_admin: number | null }
interface ThreadMessage { id: string; sender_type: 'admin' | 'client'; content: string; created_at: string | null; sender_name: string | null }

const MESSAGES_API = '/api/workspace/messages';
const THREAD_LIMIT = 50;

async function readError(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    return typeof body.error === 'string' && body.error ? body.error : fallback;
  } catch {
    return fallback;
  }
}

/** The client's portal message threads, backed by the existing /api/workspace/messages route (which enforces its own capability). */
export function ClientThreads({ clientId, canWrite, onSent }: { clientId: string; canWrite: boolean; onSent: () => void }) {
  const [threads, setThreads] = React.useState<Thread[] | null>(null);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [thread, setThread] = React.useState<ThreadMessage[]>([]);
  const [loadingThread, setLoadingThread] = React.useState(false);
  const [reply, setReply] = React.useState('');
  const [subject, setSubject] = React.useState('');
  const [firstMessage, setFirstMessage] = React.useState('');
  const [sendingKind, setSendingKind] = React.useState<'reply' | 'new' | null>(null);
  const sending = sendingKind !== null;
  const [error, setError] = React.useState<string | null>(null);
  const [listFailed, setListFailed] = React.useState(false);

  const loadThreads = React.useCallback(async () => {
    const response = await fetch(`${MESSAGES_API}?client_id=${encodeURIComponent(clientId)}&limit=${THREAD_LIMIT}`);
    if (!response.ok) throw new Error(await readError(response, 'Could not load message threads.'));
    const body = (await response.json()) as { items?: Thread[] };
    setThreads(Array.isArray(body.items) ? body.items : []);
    setListFailed(false);
  }, [clientId]);

  const loadThread = React.useCallback(async (id: string) => {
    setLoadingThread(true);
    try {
      const response = await fetch(`${MESSAGES_API}?thread_id=${encodeURIComponent(id)}`);
      if (!response.ok) throw new Error(await readError(response, 'Could not load this conversation.'));
      const body = (await response.json()) as { messages?: ThreadMessage[] };
      setThread(Array.isArray(body.messages) ? body.messages : []);
    } finally {
      setLoadingThread(false);
    }
  }, []);

  React.useEffect(() => {
    loadThreads().catch((e: unknown) => { setThreads([]); setListFailed(true); setError(e instanceof Error ? e.message : 'Could not load message threads.'); });
  }, [loadThreads]);

  const open = async (id: string) => {
    setSelectedId(id);
    setError(null);
    try { await loadThread(id); } catch (e) { setError(e instanceof Error ? e.message : 'Could not load this conversation.'); }
  };

  const send = async (kind: 'reply' | 'new', body: Record<string, string>, after: () => Promise<void>) => {
    setSendingKind(kind);
    setError(null);
    try {
      const response = await fetch(MESSAGES_API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(await readError(response, 'The message was not sent.'));
      await after();
      onSent();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The message was not sent.');
    } finally {
      setSendingKind(null);
    }
  };

  const sendReply = (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedId || !reply.trim() || sending) return;
    void send('reply', { threadId: selectedId, content: reply.trim() }, async () => { setReply(''); await Promise.all([loadThread(selectedId), loadThreads()]); });
  };

  const startThread = (event: React.FormEvent) => {
    event.preventDefault();
    if (!subject.trim() || !firstMessage.trim() || sending) return;
    void send('new', { clientId, subject: subject.trim(), content: firstMessage.trim() }, async () => { setSubject(''); setFirstMessage(''); await loadThreads(); });
  };

  return (
    <div className="min-w-0 space-y-4">
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

      {threads === null ? (
        <p className="text-sm text-muted-foreground" role="status">Loading conversations</p>
      ) : listFailed && threads.length === 0 ? null : threads.length === 0 ? (
        <p className="text-sm text-muted-foreground">No conversations with this client yet.</p>
      ) : (
        <ul aria-label="Conversations" className="space-y-1">
          {threads.map((t) => (
            <li key={t.id}>
              <button
                type="button"
                onClick={() => void open(t.id)}
                aria-current={t.id === selectedId ? 'true' : undefined}
                className={`w-full break-words rounded-lg border px-3 py-2 text-left text-sm ${t.id === selectedId ? 'border-primary bg-muted' : 'border-border hover:bg-muted/60'}`}
              >
                <span className="font-medium">{t.subject}</span>
                {(t.unread_by_admin ?? 0) > 0 && <span className="ml-2 text-xs text-muted-foreground">({t.unread_by_admin} unread)</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {threads !== null && threads.length >= THREAD_LIMIT && (
        <p className="text-xs text-muted-foreground">Showing the {THREAD_LIMIT} most recent conversations.</p>
      )}

      {selectedId && (
        <section aria-label="Conversation" className="space-y-3">
          {loadingThread ? (
            <p className="text-sm text-muted-foreground" role="status">Loading messages</p>
          ) : (
            <ul aria-label="Messages in this conversation" className="space-y-2">
              {thread.map((m) => (
                <li key={m.id} className="min-w-0 rounded-lg border border-border p-3">
                  <p className="text-xs font-medium text-muted-foreground">
                    {m.sender_type === 'client' ? 'Client' : `Staff${m.sender_name ? `: ${m.sender_name}` : ''}`}
                  </p>
                  <p className="mt-1 whitespace-pre-wrap break-words text-sm">{m.content}</p>
                </li>
              ))}
            </ul>
          )}
          {canWrite && (
            <form onSubmit={sendReply} className="space-y-2">
              <label htmlFor="thread-reply" className="text-sm font-medium">Reply</label>
              <textarea
                id="thread-reply"
                value={reply}
                onChange={(e) => setReply(e.target.value)}
                disabled={sending}
                rows={3}
                className="w-full rounded-lg border border-border bg-card px-3 py-2 text-sm"
              />
              <Button type="submit" size="sm" disabled={sending || !reply.trim()} aria-busy={sending}>
                {sendingKind === 'reply' ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> : <Send className="mr-2 h-4 w-4" aria-hidden="true" />}
                {sendingKind === 'reply' ? 'Sending' : 'Send reply'}
              </Button>
            </form>
          )}
        </section>
      )}

      {canWrite && (
        <form onSubmit={startThread} className="space-y-2 border-t border-border pt-4">
          <h3 className="text-sm font-semibold">Start a new conversation</h3>
          <label htmlFor="new-thread-subject" className="text-sm font-medium">Subject</label>
          <Input id="new-thread-subject" value={subject} onChange={(e) => setSubject(e.target.value)} disabled={sending} />
          <label htmlFor="new-thread-message" className="text-sm font-medium">Message</label>
          <textarea
            id="new-thread-message"
            value={firstMessage}
            onChange={(e) => setFirstMessage(e.target.value)}
            disabled={sending}
            rows={3}
            className="w-full rounded-lg border border-border bg-card px-3 py-2 text-sm"
          />
          <Button type="submit" size="sm" disabled={sending || !subject.trim() || !firstMessage.trim()} aria-busy={sending}>
            {sendingKind === 'new' && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
            {sendingKind === 'new' ? 'Sending' : 'Send new message'}
          </Button>
        </form>
      )}
    </div>
  );
}
