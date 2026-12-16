'use client';

import * as React from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { EmptyState } from '@/components/ui/EmptyState';
import { Loader2, MessageSquare, Plus, ArrowLeft } from 'lucide-react';

interface Thread {
  id: string;
  subject: string;
  status: string;
  last_message_at: string | null;
  unread_by_client: number | null;
}

interface Message {
  id: string;
  sender_type: 'admin' | 'client';
  content: string;
  created_at: string | null;
}

const fieldClass = 'mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm';
const formatWhen = (value: string | null) => (value ? new Date(value).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : '');

async function readError(response: Response, fallback: string) {
  const body = await response.json().catch(() => ({}));
  return typeof body.error === 'string' ? body.error : fallback;
}

/** Secure messaging with staff over /api/portal/messages (threads are scoped to the client on the server). */
export default function PortalMessages() {
  const [threads, setThreads] = React.useState<Thread[] | null>(null);
  const [active, setActive] = React.useState<{ thread: Thread; messages: Message[] } | null>(null);
  const [composing, setComposing] = React.useState(false);
  const [subject, setSubject] = React.useState('');
  const [content, setContent] = React.useState('');
  const [reply, setReply] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const loadThreads = React.useCallback(async () => {
    try {
      const response = await fetch('/api/portal/messages');
      if (!response.ok) throw new Error();
      const body = await response.json();
      // Newest conversation first.
      setThreads([...(body.threads ?? [])].reverse());
    } catch {
      setThreads([]);
      setError('We could not load your messages. Please refresh in a moment.');
    }
  }, []);

  React.useEffect(() => { void loadThreads(); }, [loadThreads]);

  // Only the newest selection may update the view: a slower earlier response, or one that lands after the client
  // opened the composer or went back to the list, is ignored.
  const selectionRef = React.useRef(0);

  const openThread = async (threadId: string) => {
    const selection = ++selectionRef.current;
    setError(null);
    try {
      const response = await fetch(`/api/portal/messages?thread_id=${encodeURIComponent(threadId)}`);
      if (selection !== selectionRef.current) return;
      if (!response.ok) {
        const message = await readError(response, 'We could not open this conversation.');
        if (selection === selectionRef.current) setError(message);
        return;
      }
      const body = await response.json();
      if (selection !== selectionRef.current || !body.thread) return;
      setComposing(false);
      setActive({ thread: body.thread, messages: body.messages ?? [] });
      setThreads((current) => current?.map((thread) => (thread.id === threadId ? { ...thread, unread_by_client: 0 } : thread)) ?? current);
    } catch {
      // Keep the current conversation on screen so the client can try again.
      if (selection === selectionRef.current) setError('We could not open this conversation. Please check your connection and try again.');
    }
  };

  const send = async (payload: Record<string, string>) => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/api/portal/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) { setError(await readError(response, 'Your message was not sent. Please try again.')); return null; }
      return (await response.json()) as { thread_id?: string };
    } catch {
      setError('Your message was not sent. Please check your connection and try again.');
      return null;
    } finally {
      setBusy(false);
    }
  };

  const sendReply = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!active || !reply.trim()) return;
    const result = await send({ thread_id: active.thread.id, content: reply.trim() });
    if (!result) return;
    setReply('');
    await openThread(active.thread.id);
  };

  const startThread = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!subject.trim() || !content.trim()) return;
    const result = await send({ subject: subject.trim(), content: content.trim() });
    if (!result) return;
    setSubject('');
    setContent('');
    setComposing(false);
    await loadThreads();
    if (result.thread_id) await openThread(result.thread_id);
  };

  const errorBox = error && (
    <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>
  );

  if (threads === null) {
    return (
      <div className="flex items-center gap-2 text-muted-foreground" role="status">
        <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" /> Loading messages
      </div>
    );
  }

  return (
    <div className="space-y-4">
    {errorBox}
    <div className="grid grid-cols-1 gap-6 md:grid-cols-[18rem_minmax(0,1fr)]">
      <Card className={`bg-card/80 border-border/50 ${active || composing ? 'hidden md:block' : ''}`}>
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <CardTitle className="font-display text-lg">Conversations</CardTitle>
          <Button size="sm" variant="outline" onClick={() => { selectionRef.current += 1; setComposing(true); setActive(null); setError(null); }}>
            <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
            New message
          </Button>
        </CardHeader>
        <CardContent>
          {threads.length === 0 ? (
            <EmptyState icon={MessageSquare} title="No messages yet" description="Questions about your file? Start a conversation with our team." className="py-6" />
          ) : (
            <ul className="space-y-2">
              {threads.map((thread) => (
                <li key={thread.id}>
                  <button
                    type="button"
                    onClick={() => void openThread(thread.id)}
                    aria-current={active?.thread.id === thread.id ? 'true' : undefined}
                    className={`w-full rounded-lg border p-3 text-left transition-colors ${active?.thread.id === thread.id ? 'border-secondary/60 bg-secondary/10' : 'border-border/60 hover:bg-muted/40'}`}
                  >
                    <span className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-medium text-foreground">{thread.subject}</span>
                      {(thread.unread_by_client ?? 0) > 0 && <Badge variant="info">New</Badge>}
                    </span>
                    <span className="mt-1 block text-xs text-muted-foreground">{formatWhen(thread.last_message_at)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <div className={`min-w-0 space-y-4 ${active || composing ? '' : 'hidden md:block'}`}>
        {composing ? (
          <Card className="bg-card/80 border-border/50">
            <CardHeader><CardTitle className="font-display text-lg">New message</CardTitle></CardHeader>
            <CardContent>
              <form onSubmit={startThread} className="space-y-3">
                <div>
                  <label htmlFor="portal-message-subject" className="text-sm font-medium">Subject</label>
                  <input id="portal-message-subject" value={subject} onChange={(e) => setSubject(e.target.value)} readOnly={busy} maxLength={200} required className={fieldClass} />
                </div>
                <div>
                  <label htmlFor="portal-message-content" className="text-sm font-medium">Message</label>
                  <textarea id="portal-message-content" value={content} onChange={(e) => setContent(e.target.value)} readOnly={busy} maxLength={10000} required className={`${fieldClass} min-h-[140px]`} />
                </div>
                <div className="flex gap-2">
                  <Button type="button" variant="outline" onClick={() => setComposing(false)}>Cancel</Button>
                  <Button type="submit" disabled={busy || !subject.trim() || !content.trim()}>
                    {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
                    Send message
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>
        ) : active ? (
          <Card className="bg-card/80 border-border/50">
            <CardHeader className="space-y-2">
              <button type="button" onClick={() => { selectionRef.current += 1; setActive(null); }} className="flex items-center gap-1 text-sm text-muted-foreground md:hidden">
                <ArrowLeft className="h-4 w-4" aria-hidden="true" /> All conversations
              </button>
              <CardTitle className="font-display text-lg break-words">{active.thread.subject}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <ol className="space-y-3">
                {active.messages.map((message) => (
                  <li
                    key={message.id}
                    className={`max-w-[85%] rounded-lg p-3 text-sm ${message.sender_type === 'client' ? 'ml-auto bg-secondary/15' : 'bg-muted/40'}`}
                  >
                    <span className="block text-xs text-muted-foreground">
                      {message.sender_type === 'client' ? 'You' : 'Our team'} · {formatWhen(message.created_at)}
                    </span>
                    <span className="mt-1 block whitespace-pre-wrap break-words text-foreground">{message.content}</span>
                  </li>
                ))}
              </ol>
              <form onSubmit={sendReply} className="space-y-2">
                <label htmlFor="portal-message-reply" className="text-sm font-medium">Your reply</label>
                <textarea id="portal-message-reply" value={reply} onChange={(e) => setReply(e.target.value)} readOnly={busy} maxLength={10000} className={`${fieldClass} min-h-[100px]`} />
                <Button type="submit" disabled={busy || !reply.trim()}>
                  {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
                  Send reply
                </Button>
              </form>
            </CardContent>
          </Card>
        ) : (
          <p className="hidden text-sm text-muted-foreground md:block">Choose a conversation, or start a new one.</p>
        )}
      </div>
    </div>
    </div>
  );
}
