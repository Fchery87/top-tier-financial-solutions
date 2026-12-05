import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CommunicationsFeed } from '@/components/workspace/client-detail/CommunicationsFeed';
import type { FeedEntry } from '@/lib/communications-feed';

const entry = (id: string, kind: FeedEntry['kind'], title: string, at = '2026-12-02T10:00:00.000Z', detail: string | null = null): FeedEntry =>
  ({ id, at, kind, title, detail, href: `/workspace/clients/c1/messages` });

const first = {
  entries: [entry('m1', 'message_in', 'Question', '2026-12-03T10:00:00.000Z', 'Hello <b>there</b>'), entry('e1', 'email', 'Welcome email')],
  nextBefore: '2026-12-02T10:00:00.000Z',
};

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('CommunicationsFeed', () => {
  it('renders a list with the kind as text and escapes content', () => {
    render(<CommunicationsFeed clientId="c1" initial={first} />);
    const list = screen.getByRole('list', { name: 'Communications' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(within(items[0]).getByText('Message from client')).toBeInTheDocument();
    expect(within(items[1]).getByText('Email')).toBeInTheDocument();
    expect(screen.getByText('Hello <b>there</b>')).toBeInTheDocument();
  });

  it('shows an empty state and no button without a cursor', () => {
    render(<CommunicationsFeed clientId="c1" initial={{ entries: [], nextBefore: null }} />);
    expect(screen.getByText('No communications yet.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load older' })).toBeNull();
  });

  it('loads older entries with the before cursor, appends them without repeats and hides the button at the end', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      entries: [entry('e1', 'email', 'Welcome email'), entry('n1', 'note', 'Old note', '2026-12-01T10:00:00.000Z')],
      nextBefore: null,
    })));
    vi.stubGlobal('fetch', fetchMock);
    render(<CommunicationsFeed clientId="c1" initial={first} />);
    await user.click(screen.getByRole('button', { name: 'Load older' }));
    await waitFor(() => expect(screen.getByText('Old note')).toBeInTheDocument());
    const url = String((fetchMock.mock.calls[0] as unknown[])[0]);
    expect(url).toContain('/api/workspace/clients/c1/feed?');
    expect(url).toContain('before=2026-12-02T10%3A00%3A00.000Z');
    expect(screen.getAllByText('Welcome email')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Load older' })).toBeNull();
  });

  it('is disabled while loading', async () => {
    const user = userEvent.setup();
    let release: (r: Response) => void = () => {};
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { release = resolve; })));
    render(<CommunicationsFeed clientId="c1" initial={first} />);
    await user.click(screen.getByRole('button', { name: 'Load older' }));
    expect(screen.getByRole('button', { name: 'Loading' })).toBeDisabled();
    release(new Response(JSON.stringify({ entries: [], nextBefore: null })));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Loading' })).toBeNull());
  });

  it('shows an error and keeps the button when loading fails', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    render(<CommunicationsFeed clientId="c1" initial={first} />);
    await user.click(screen.getByRole('button', { name: 'Load older' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load communications');
    expect(screen.getByRole('button', { name: 'Load older' })).toBeEnabled();
  });
});
