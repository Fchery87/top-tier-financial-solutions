import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MessagesTab } from '@/components/workspace/client-detail/MessagesTab';

const initialFeed = { entries: [], nextBefore: null };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const thread = { id: 't1', subject: 'Your <i>report</i>', status: 'open', last_message_at: null, unread_by_admin: 0 };
const messagesBody = { messages: [{ id: 'm1', sender_type: 'client', content: '<script>x</script> hi', created_at: null, sender_name: null }] };

let calls: Array<{ url: string; init?: RequestInit }>;
function stubFetch(postResponse: () => Response = () => json({ id: 'new' })) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (init?.method === 'POST') return postResponse();
    if (url.includes('thread_id=')) return json(messagesBody);
    if (url.includes('/feed')) return json({ entries: [], nextBefore: null });
    return json({ items: [thread] });
  }));
}

beforeEach(() => { vi.restoreAllMocks(); stubFetch(); });

describe('MessagesTab', () => {
  it('lists the client threads and escapes their text', async () => {
    const user = userEvent.setup();
    render(<MessagesTab clientId="c1" canRead canWrite initialFeed={initialFeed} />);
    expect(calls[0].url).toContain('client_id=c1');
    await user.click(await screen.findByRole('button', { name: /Your <i>report<\/i>/ }));
    expect(await screen.findByText('<script>x</script> hi')).toBeInTheDocument();
    expect(document.querySelector('script')).toBeNull();
  });

  it('sends a reply through the existing messages API and disables the form while sending', async () => {
    const user = userEvent.setup();
    let release: (r: Response) => void = () => {};
    stubFetch(() => { throw new Error('unused'); });
    const fetchMock = vi.mocked(globalThis.fetch);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) =>
      init?.method === 'POST' ? new Promise<Response>((resolve) => { calls.push({ url: String(url), init }); release = resolve; }) : base(url, init));
    render(<MessagesTab clientId="c1" canRead canWrite initialFeed={initialFeed} />);
    await user.click(await screen.findByRole('button', { name: /Your/ }));
    await user.type(await screen.findByLabelText('Reply'), 'Thanks');
    await user.click(screen.getByRole('button', { name: 'Send reply' }));
    expect(screen.getByLabelText('Reply')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Sending' })).toBeDisabled();
    release(json({ id: 'x' }));
    await waitFor(() => expect(screen.getByLabelText('Reply')).toBeEnabled());
    const post = calls.find((c) => c.init?.method === 'POST')!;
    expect(post.url).toBe('/api/workspace/messages');
    expect(JSON.parse(String(post.init!.body))).toEqual({ threadId: 't1', content: 'Thanks' });
  });

  it('shows the API error when sending fails and keeps the draft', async () => {
    const user = userEvent.setup();
    stubFetch(() => json({ error: 'Failed to send message' }, 500));
    render(<MessagesTab clientId="c1" canRead canWrite initialFeed={initialFeed} />);
    await user.click(await screen.findByRole('button', { name: /Your/ }));
    await user.type(await screen.findByLabelText('Reply'), 'Thanks');
    await user.click(screen.getByRole('button', { name: 'Send reply' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to send message');
    expect(screen.getByLabelText('Reply')).toHaveValue('Thanks');
  });

  it('starts a new thread for this client', async () => {
    const user = userEvent.setup();
    render(<MessagesTab clientId="c1" canRead canWrite initialFeed={initialFeed} />);
    await screen.findByRole('button', { name: /Your/ });
    const submit = screen.getByRole('button', { name: 'Send new message' });
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText('Subject'), 'Hello');
    await user.type(screen.getByLabelText('Message'), 'Welcome');
    await user.click(submit);
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.init?.method === 'POST')!;
    expect(JSON.parse(String(post.init!.body))).toEqual({ clientId: 'c1', subject: 'Hello', content: 'Welcome' });
  });

  it('hides compose without messages:write and the thread without messages:read', async () => {
    const { unmount } = render(<MessagesTab clientId="c1" canRead canWrite={false} initialFeed={initialFeed} />);
    await screen.findByRole('button', { name: /Your/ });
    expect(screen.queryByRole('button', { name: 'Send new message' })).toBeNull();
    unmount();
    render(<MessagesTab clientId="c1" canRead={false} canWrite={false} initialFeed={initialFeed} />);
    expect(screen.getByText('You do not have access to read messages.')).toBeInTheDocument();
  });

  it('does not say there are no conversations when loading them failed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'Failed to fetch messages' }, 500)));
    render(<MessagesTab clientId="c1" canRead canWrite initialFeed={initialFeed} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch messages');
    expect(screen.queryByText(/No conversations with this client yet/)).toBeNull();
  });

  it('says when the thread list is cut at 50', async () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ ...thread, id: `t${i}`, subject: `S${i}` }));
    vi.stubGlobal('fetch', vi.fn(async () => json({ items: many })));
    render(<MessagesTab clientId="c1" canRead canWrite initialFeed={initialFeed} />);
    expect(await screen.findByText('Showing the 50 most recent conversations.')).toBeInTheDocument();
  });
});