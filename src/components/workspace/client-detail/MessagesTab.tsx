'use client';

import * as React from 'react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/Card';
import type { FeedPage } from '@/lib/communications-feed';
import { ClientThreads } from './ClientThreads';
import { CommunicationsFeed } from './CommunicationsFeed';

interface MessagesTabProps {
  clientId: string;
  /** messages:read. Without it the conversation panel is not shown and the feed carries no message text. */
  canRead: boolean;
  /** messages:write. Without it the thread is read-only. */
  canWrite: boolean;
  initialFeed: FeedPage;
}

export function MessagesTab({ clientId, canRead, canWrite, initialFeed }: MessagesTabProps) {
  const [reloadToken, setReloadToken] = React.useState(0);
  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-2">
      <Card className="min-w-0 bg-card border border-border">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-semibold">Conversations</CardTitle>
          <CardDescription>Portal messages with this client</CardDescription>
        </CardHeader>
        <CardContent>
          {canRead ? (
            <ClientThreads clientId={clientId} canWrite={canWrite} onSent={() => setReloadToken((n) => n + 1)} />
          ) : (
            <p className="text-sm text-muted-foreground">You do not have access to read messages.</p>
          )}
        </CardContent>
      </Card>
      <Card className="min-w-0 bg-card border border-border">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-semibold">Communications</CardTitle>
          <CardDescription>Messages, emails, requests, agreements, documents and notes, newest first</CardDescription>
        </CardHeader>
        <CardContent>
          <CommunicationsFeed clientId={clientId} initial={initialFeed} reloadToken={reloadToken} />
        </CardContent>
      </Card>
    </div>
  );
}
